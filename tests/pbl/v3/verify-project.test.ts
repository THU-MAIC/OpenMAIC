import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { SandboxError } from '@/lib/sandbox/errors';
import { afterEach, expect, it, vi } from 'vitest';
import { compileSource } from '@/lib/server/pbl-v3/generation/source';
import {
  missingProjectSetup,
  ProjectVerificationUnavailable,
  runnableProjectsAvailable,
  verifyProject,
  verifyStarter,
} from '@/lib/server/pbl-v3/generation/verify';
import { alternative, authorSource, javaDraft, pythonDraft } from './author-fixture';

vi.mock('server-only', () => ({}));
const settings = vi.hoisted(() => vi.fn());
const resolveDriver = vi.hoisted(() => vi.fn());
vi.mock('@/lib/server/agent-runtime/agent-driver-model', () => ({
  resolveAgentDriverModel: resolveDriver,
}));
vi.mock('@/lib/server/model-config/runtime', () => ({
  backgroundWorkspaceId: async () => 'workspace',
}));
const service = vi.hoisted(() => ({
  create: vi.fn(),
  writeText: vi.fn(),
  readText: vi.fn(),
  startCommand: vi.fn(),
  destroy: vi.fn(),
  command: vi.fn(),
}));
vi.mock('@/lib/server/sandbox/settings', () => ({ sandboxSettingsView: settings }));
vi.mock('@/lib/server/sandbox/service', () => ({
  SandboxService: { forProjectVerification: async () => service },
}));
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it('needs sandbox, preview and checkpoint support but allocates nothing to check availability', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://example.invalid/test');
  const configured = {
    configured: true,
    previewConfigured: true,
    checkpointConfigured: true,
    fields: { enabled: true, template: 'code' },
    keySet: true,
  };
  settings.mockResolvedValue(configured);
  const available = () => runnableProjectsAvailable('author');
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'false');
  expect(await available()).toBe(false);
  expect(settings).not.toHaveBeenCalled();
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
  resolveDriver.mockRejectedValueOnce(new Error('Agent disabled'));
  expect(await available()).toBe(false);
  expect(await available()).toBe(true);
  expect(resolveDriver).toHaveBeenLastCalledWith('workspace');
  for (const key of ['configured', 'previewConfigured', 'checkpointConfigured']) {
    settings.mockResolvedValue({ ...configured, [key]: false });
    expect(await available()).toBe(false);
  }
  settings.mockRejectedValue(new Error('Unavailable'));
  expect(await available()).toBe(false);
  expect(service.create).not.toHaveBeenCalled();
});

it('names each missing part of the setup', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://example.invalid/test');
  expect(await missingProjectSetup('author')).toEqual(['the agent runtime']);
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
  resolveDriver.mockRejectedValue(new Error('Agent disabled'));
  const view = { configured: false, previewConfigured: true, checkpointConfigured: true };
  settings.mockResolvedValue({ ...view, fields: { enabled: false, template: '' }, keySet: false });
  expect(await missingProjectSetup('author')).toEqual([
    'an agent model that supports tool calling',
    'an enabled sandbox',
    'a sandbox API key',
    'a sandbox code template',
  ]);
  settings.mockResolvedValue({ ...view, fields: { enabled: true, template: '' }, keySet: true });
  resolveDriver.mockResolvedValue({});
  expect(await missingProjectSetup('author')).toEqual(['a sandbox code template']);
  settings.mockResolvedValue({ ...view, fields: { enabled: true, template: 'x' }, keySet: true });
  expect(await missingProjectSetup('author')).toEqual(['valid sandbox connection settings']);
});

function setup(fault = '') {
  const candidate = compileSource(authorSource(pythonDraft(), false));
  let phase = 'starter';
  service.create.mockResolvedValue({ state: 'running', workspaceReady: true });
  service.destroy.mockResolvedValue({ state: 'destroyed' });
  service.writeText.mockImplementation((_id, path) => {
    phase = path.split('/')[0];
  });
  service.startCommand.mockImplementation((_id, { requestId, command, cwd }) => {
    expect(cwd).toBe('/home/user/project/' + phase);
    const ok = { id: requestId, state: 'exited', exitCode: 0, stdout: '', stderr: '' };
    if (command.includes('OPENMAIC_PREVIEW')) {
      if (fault === 'second-button' && phase === 'reference-2') return { ...ok, exitCode: 13 };
      if (fault === 'browser') return { ...ok, exitCode: 10 };
      if (fault === 'server') return { ...ok, exitCode: 17 };
      if (fault === 'mismatch') return { ...ok, exitCode: 12 };
      if (fault === 'body') return { ...ok, exitCode: 18 };
      if (fault === 'starter-result' || (fault === 'missing-result' && phase === 'reference'))
        return { ...ok, exitCode: 19 };
      if (fault === 'inert') return { ...ok, exitCode: 16 };
      if (fault === 'button' && phase === 'reference') return { ...ok, exitCode: 13 };
      return { ...ok, stdout: 'preview-ok\n' };
    }
    if (!command.includes('PBL_RESULT:')) return ok;
    if (fault === 'private-build')
      return { ...ok, stdout: 'PBL_CHECK_COMPILE_ERROR:' + requestId + '\n' };
    if (fault === 'no-receipt') return ok;
    const checks = candidate.project.evaluations.steps!.cases.map((c) => {
      const pass =
        c.id === 'protected' ||
        (phase === 'negative' && fault === 'only-first' && c.id === 'case-2') ||
        phase.startsWith('reference') !== (phase === fault);
      const crash = fault === 'crash' && !pass;
      return {
        id: c.id,
        exitCode: crash ? 1 : 0,
        reason: crash ? 'execution' : null,
        stdoutDigest: createHash('sha256')
          .update(pass ? c.stdout : 'incorrect')
          .digest('hex'),
      };
    });
    return {
      ...ok,
      stdout: 'PBL_RESULT:' + requestId + ':' + JSON.stringify({ build: true, checks }),
    };
  });
  return candidate;
}

it('runs the classroom checks on three versions and both previews without changing the package', async () => {
  const candidate = setup();
  const before = JSON.stringify(candidate.bundle);
  await verifyProject(candidate, 'owner');
  expect(JSON.stringify(candidate.bundle)).toBe(before);
  expect(service.create).toHaveBeenCalledOnce();
  expect(service.destroy).toHaveBeenCalledWith(service.create.mock.calls[0]![0]);
  const commands = service.startCommand.mock.calls.map(([, input]) => input.command as string);
  expect(commands.filter((cmd) => cmd.includes('PBL_RESULT:'))).toHaveLength(3);
  const previews = commands.filter((cmd) => cmd.includes('OPENMAIC_PREVIEW'));
  expect(previews).toHaveLength(2);
  for (const cmd of previews) {
    expect(cmd).toContain('page.expect_request');
    expect(cmd).toContain('content-security-policy');
    expect(cmd).not.toContain(candidate.reference['blocks.py']);
  }
});

it('returns optional images only from a verified preview and strips embedded non-image bytes', async () => {
  const pixels = await sharp({
    create: { width: 1280, height: 720, channels: 3, background: 'red' },
  })
    .jpeg()
    .toBuffer();
  const encoded = Buffer.concat([pixels, Buffer.from('private trailing bytes')]).toString('base64');
  service.readText.mockResolvedValue(encoded + '\n' + encoded);
  const candidate = { ...setup(), alternatives: [alternative('python3')] };
  const images = await verifyProject(candidate, 'owner', undefined, 'all', true);
  expect(images).toHaveLength(2);
  for (const image of images!) {
    expect(image).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    const data = Buffer.from(image.data, 'base64');
    expect(data.includes('private trailing bytes')).toBe(false);
    expect(data.byteLength).toBeLessThanOrEqual(80 * 1024);
  }
  expect(service.readText).toHaveBeenCalledWith(
    expect.any(String),
    expect.stringMatching(/^reference\/preview-[\da-f-]+\.txt$/),
    expect.any(AbortSignal),
  );
  expect(await verifyProject(candidate, 'owner')).toBeUndefined();
  expect(await verifyProject(candidate, 'owner', undefined, 'tests', true)).toBeUndefined();
  expect(service.readText).toHaveBeenCalledOnce();
  service.readText.mockRejectedValueOnce(new Error('File missing'));
  expect(await verifyProject(candidate, 'owner', undefined, 'preview', true)).toBeUndefined();
  await expect(verifyProject(setup('button'), 'owner', undefined, 'preview', true)).rejects.toThrow(
    'UI actions',
  );
  expect(service.readText).toHaveBeenCalledTimes(2);
});

it('releases the workspace if cancelled during image transfer and never returns a verdict', async () => {
  const controller = new AbortController();
  const candidate = setup();
  service.readText.mockImplementationOnce(async (_id, _path, signal: AbortSignal) => {
    controller.abort();
    signal.throwIfAborted();
  });
  await expect(
    verifyProject(candidate, 'owner', controller.signal, 'all', true),
  ).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(service.readText).toHaveBeenCalledOnce();
  expect(service.destroy).toHaveBeenCalledOnce();
});

it.each([
  ['starter', 'starter must run'],
  ['negative', 'negative must run'],
  ['reference', 'reference must pass'],
  ['crash', 'output mismatch'],
  ['button', 'UI actions'],
  ['browser', 'Chromium'],
  ['mismatch', 'successful HTTP response'],
  ['body', 'POST body differs'],
  ['starter-result', 'starter response already contains'],
  ['missing-result', 'reference response does not contain'],
])('rejects %s failures and always releases the sandbox', async (fault, message) => {
  await expect(verifyProject(setup(fault), 'owner')).rejects.toThrow(message);
  expect(service.destroy).toHaveBeenCalledOnce();
});

it.each([
  ['server', 'application'],
  ['mismatch', 'preview'],
  ['inert', 'application'],
  ['button', 'preview'],
  ['reference', 'assessment'],
])('targets %s failures at %s', async (fault, part) => {
  await expect(verifyProject(setup(fault), 'owner')).rejects.toMatchObject({ part });
  expect(service.destroy).toHaveBeenCalledOnce();
});

it('keeps a busy sandbox separate from failed code or a provider payment error', async () => {
  const candidate = setup();
  service.create.mockRejectedValueOnce(new SandboxError('SANDBOX_LIMIT', 429, 'limit'));
  await expect(verifyProject(candidate, 'owner')).rejects.toMatchObject({
    code: 'PROJECT_SANDBOX_BUSY',
  });
  expect(service.destroy).not.toHaveBeenCalled();
  expect(service.startCommand).not.toHaveBeenCalled();
});

it('routes compiler errors in a private check to assessment repair, and missing receipts to retry', async () => {
  await expect(verifyProject(setup('private-build'), 'owner')).rejects.toMatchObject({
    part: 'assessment',
    message: expect.stringContaining('check script'),
  });
  await expect(verifyProject(setup('no-receipt'), 'owner')).rejects.toBeInstanceOf(
    ProjectVerificationUnavailable,
  );
});

it('does not retry an uncertain allocation and masks provider details', async () => {
  const candidate = setup();
  service.create.mockRejectedValue(new Error('provider details'));
  await expect(verifyProject(candidate, 'owner')).rejects.toBeInstanceOf(
    ProjectVerificationUnavailable,
  );
  expect(service.destroy).toHaveBeenCalledWith(service.create.mock.calls[0]![0]);
  expect(service.startCommand).not.toHaveBeenCalled();
});

it('cancels between sandbox calls before sending more code', async () => {
  const candidate = setup();
  const controller = new AbortController();
  service.writeText.mockImplementationOnce(() => controller.abort());
  await expect(verifyProject(candidate, 'owner', controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(service.destroy).toHaveBeenCalledOnce();
  expect(service.writeText).toHaveBeenCalledOnce();
  expect(service.startCommand).not.toHaveBeenCalled();
});

it('withholds a verified project when sandbox release is uncertain', async () => {
  const candidate = setup();
  service.destroy.mockResolvedValue({ state: 'unknown' });
  await expect(verifyProject(candidate, 'owner')).rejects.toThrow('release');
});

it('reports missing build tools as an installation problem', async () => {
  const candidate = setup();
  service.startCommand.mockResolvedValueOnce({ state: 'exited', exitCode: 127 });
  await expect(verifyProject(candidate, 'owner')).rejects.toBeInstanceOf(
    ProjectVerificationUnavailable,
  );
  expect(service.destroy).toHaveBeenCalledOnce();
});

it.each([pythonDraft(), javaDraft()])(
  'can build a $profile starter before assessment and preview checks exist',
  async ({ profile, starter, application }) => {
    setup();
    await verifyStarter({ profile, starter, application }, 'owner');
    expect(service.startCommand).toHaveBeenCalledOnce();
    const build = service.startCommand.mock.calls[0]![1];
    expect(build.command).toContain(profile === 'java' ? 'javac -d .classes' : 'ast.parse');
    expect(build.command).not.toMatch(/PBL_RESULT|OPENMAIC_PREVIEW/);
    expect(service.destroy).toHaveBeenCalledOnce();
  },
);

it('rejects invalid draft paths before allocation and reports only the affected section', async () => {
  const draft = pythonDraft();
  draft.starter['../outside'] = 'private body';
  await expect(verifyStarter(draft, 'owner')).rejects.toMatchObject({
    part: 'application',
    message: expect.not.stringContaining('private body'),
  });
  expect(service.create).not.toHaveBeenCalled();
});

it.each([
  ['tests', 4, 4, 0],
  ['preview', 3, 0, 3],
  ['all', 4, 4, 3],
] as const)(
  'runs just the %s checks in distinct source trees for both references',
  async (scope, builds, tests, previews) => {
    const extra = { ...alternative('python3'), id: '../private-name' };
    const candidate = { ...setup(), alternatives: [extra], failsCase: 1 };
    await verifyProject(candidate, 'owner', undefined, scope);
    const runs = service.startCommand.mock.calls.map(([, v]) => v);
    expect(runs.filter((v) => v.command.includes('PBL_RESULT:'))).toHaveLength(tests);
    expect(runs.filter((v) => v.command.includes('OPENMAIC_PREVIEW'))).toHaveLength(previews);
    expect(new Set(runs.map((v) => v.cwd)).size).toBe(builds);
    expect(runs).toHaveLength(builds + tests + previews);
    expect(service.writeText).toHaveBeenCalledWith(
      expect.any(String),
      'reference-2/blocks.py',
      extra.files['blocks.py'],
    );
    expect(runs.every((v) => !v.cwd.includes(extra.id))).toBe(true);
    expect(service.destroy).toHaveBeenCalledOnce();
  },
);

it.each([
  ['reference-2', 'assessment'],
  ['second-button', 'preview'],
])('rejects a broken additional solution (%s) with targeted feedback', async (fault, part) => {
  const candidate = { ...setup(fault), alternatives: [alternative('python3')] };
  await expect(verifyProject(candidate, 'owner')).rejects.toMatchObject({
    part,
    message: expect.stringContaining('reference-2'),
  });
  expect(service.destroy).toHaveBeenCalledOnce();
});

it('requires the intended failure even when the negative fails a different test', async () => {
  const candidate = { ...setup('only-first'), failsCase: 2 };
  await expect(verifyProject(candidate, 'owner')).rejects.toMatchObject({
    part: 'assessment',
    message: 'The negative must fail case-2 by output mismatch.',
  });
  expect(service.destroy).toHaveBeenCalledOnce();
  await verifyProject({ ...candidate, failsCase: 1 }, 'owner');
});

it('does not feed private build diagnostics to the author', async () => {
  const candidate = setup();
  service.startCommand.mockResolvedValueOnce({
    state: 'exited',
    exitCode: 1,
    stderr: 'private solution',
  });
  await expect(verifyProject(candidate, 'owner')).rejects.toMatchObject({
    part: 'application',
    message: expect.not.stringContaining('private solution'),
  });
  expect(service.destroy).toHaveBeenCalledOnce();
});

import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { assembleProject } from '@/lib/server/pbl-v3/generation/author';
import {
  ProjectVerificationUnavailable,
  runnableProjectsAvailable,
  verifyProject,
} from '@/lib/server/pbl-v3/generation/verify';
import { pythonDraft } from './author-fixture';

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
  const configured = { configured: true, previewConfigured: true, checkpointConfigured: true };
  settings.mockResolvedValue(configured);
  const available = () => runnableProjectsAvailable({ workspaceId: 'workspace' });
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'false');
  expect(await available()).toBe(false);
  expect(settings).not.toHaveBeenCalled();
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
  resolveDriver.mockRejectedValueOnce(new Error('Agent disabled'));
  expect(await available()).toBe(false);
  expect(await runnableProjectsAvailable({ ownerId: 'author' })).toBe(true);
  expect(resolveDriver).toHaveBeenLastCalledWith('workspace');
  for (const key of Object.keys(configured)) {
    settings.mockResolvedValue({ ...configured, [key]: false });
    expect(await available()).toBe(false);
  }
  settings.mockRejectedValue(new Error('Unavailable'));
  expect(await available()).toBe(false);
  expect(service.create).not.toHaveBeenCalled();
});

function setup(fault = '') {
  const candidate = assembleProject(pythonDraft());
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
      if (fault === 'browser') return { ...ok, exitCode: 10 };
      if (fault === 'button' && phase === 'reference') return { ...ok, exitCode: 13 };
      return { ...ok, stdout: 'preview-ok\n' };
    }
    if (!command.includes('PBL_RESULT:')) return ok;
    const checks = candidate.project.evaluations.m1!.cases.map((c) => {
      const pass = c.id === 'protected' || (phase === 'reference') !== (phase === fault);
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
    expect(cmd).toContain('page.expect_response');
    expect(cmd).toContain('content-security-policy');
    expect(cmd).not.toContain(candidate.reference['blocks.py']);
  }
});

it.each([
  ['starter', 'starter must run'],
  ['negative', 'negative must run'],
  ['reference', 'reference must pass'],
  ['crash', 'output mismatch'],
  ['button', 'UI actions'],
  ['browser', 'Chromium'],
])('rejects %s failures and always releases the sandbox', async (fault, message) => {
  await expect(verifyProject(setup(fault), 'owner')).rejects.toThrow(message);
  expect(service.destroy).toHaveBeenCalledOnce();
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

import { afterEach, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { SandboxError, sandboxNotFound } from '@/lib/sandbox/errors';
import { projectEnvironment } from '@/lib/server/pbl-v3/project-model';
import {
  configureProjectModelProvider,
  projectModelAccess,
  resetProjectModelProviderForTests,
} from '@/lib/server/project-model';

const study = { id: 'study', owner_id: 'owner', stage_id: 'course' };
const context = { studyId: 'study', ownerId: 'owner', stageId: 'course', environmentId: 'env' };
const endpoint = 'https://models.example.org/api/v1';
const secret = 'fake-private-value';
const envs = { OPENAI_API_KEY: secret, OPENAI_BASE_URL: endpoint, OPENAI_MODEL: 'project' };

function fixture() {
  const env = { id: 'env', state: 'running' };
  const service = {
    get: vi.fn().mockRejectedValue(sandboxNotFound()),
    create: vi.fn().mockResolvedValue(env),
    reconcile: vi.fn().mockResolvedValue(env),
  };
  const provider = {
    baseUrl: vi.fn(() => endpoint),
    issue: vi.fn().mockResolvedValue(envs),
    verify: vi.fn().mockResolvedValue(undefined),
  };
  configureProjectModelProvider(provider);
  return { service, provider, env, ...projectEnvironment(service, study, true) };
}
afterEach(() => {
  resetProjectModelProviderForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('keeps the template fallback and skips hooks for ordinary projects', async () => {
  vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', undefined);
  expect(projectModelAccess(study.owner_id)).toBe('unavailable');
  vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', 'relay');
  expect(projectModelAccess(study.owner_id)).toBe('available');
  resetProjectModelProviderForTests();
  vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', undefined);
  const { service, provider } = fixture();
  expect(projectModelAccess(study.owner_id)).toBe('available');
  await projectEnvironment(service, study, false).prepare('env');
  expect(service.create).toHaveBeenCalledWith('env', 'pbl-study');
  expect(provider.issue).not.toHaveBeenCalled();
});

it('keeps a failed host preflight private and never falls back to the template', () => {
  vi.stubEnv('OPENMAIC_PROJECT_MODEL_TEMPLATE', 'relay');
  configureProjectModelProvider({
    baseUrl: () => endpoint,
    access() {
      throw new Error(secret);
    },
    issue: vi.fn(),
    verify: vi.fn(),
  });
  expect(projectModelAccess(study.owner_id)).toBe('unavailable');
});

it('fills the project client settings and preserves additional host variables', async () => {
  const { prepare, service, provider } = fixture();
  provider.issue
    .mockResolvedValueOnce({ OPENAI_API_KEY: secret })
    .mockResolvedValueOnce({ OPENAI_API_KEY: secret, EXTRA: 'value' });
  await prepare('env');
  await prepare('new');
  expect(service.create.mock.calls[0]![3].envs).toEqual(envs);
  expect(service.create.mock.calls[1]![3].envs).toEqual({ ...envs, EXTRA: 'value' });
});

it.each([
  ['missing key', { OPENAI_BASE_URL: endpoint, OPENAI_MODEL: 'project' }],
  ['blank key', { OPENAI_API_KEY: '  ' }],
  ['conflicting URL', { ...envs, OPENAI_BASE_URL: 'https://elsewhere.example.org/v1' }],
  ['conflicting model', { ...envs, OPENAI_MODEL: 'other' }],
] as const)('rejects a %s before allocation', async (_reason, variables) => {
  const { prepare, service, provider } = fixture();
  provider.issue.mockResolvedValue(variables);
  await expect(prepare('env')).rejects.toThrow('Retry preparation');
  expect(service.create).not.toHaveBeenCalled();
});

it('supplies launch variables on each unallocated retry and after replacement', async () => {
  const { prepare, service, provider, env } = fixture();
  service.create.mockRejectedValueOnce(new Error('reservation failed'));
  await expect(prepare('env')).rejects.toThrow('reservation failed');
  expect(await prepare('env')).toEqual(env);
  await prepare('new');
  expect(provider.issue.mock.calls).toEqual([
    [context],
    [context],
    [{ ...context, environmentId: 'new' }],
  ]);
  for (const call of service.create.mock.calls)
    expect(call[3]).toEqual({ envs, hostname: 'models.example.org' });
  expect(provider.verify).not.toHaveBeenCalled();
});

it('verifies a recovered allocation, preserves public refusals and skips destroyed resources', async () => {
  const { prepare, verify, service, provider, env } = fixture();
  service.get.mockResolvedValue(env);
  expect(await prepare('env')).toEqual(env);
  expect(provider.verify).toHaveBeenCalledWith(context);
  const refusal = new SandboxError(
    'SANDBOX_CONFLICT',
    409,
    'Save a checkpoint and recreate the environment.',
  );
  provider.verify.mockRejectedValue(refusal);
  await expect(verify('env')).rejects.toBe(refusal);
  await expect(prepare('env')).rejects.toBe(refusal);
  service.reconcile.mockResolvedValue({ ...env, state: 'destroyed' });
  expect((await prepare('env')).state).toBe('destroyed');
  expect(provider.issue).not.toHaveBeenCalled();
  expect(service.create).not.toHaveBeenCalled();
});

it.each([
  'https://models.example.org/api',
  'http://models.example.org/v1',
  'https://user:key@models.example.org/v1',
  'https://*.example.org/v1',
  'https://models.example.org/*/v1',
  'https://models.example.org/%2A/v1',
  'https://models.example.org/v1?token=value',
])('rejects %s before allocation', async (url) => {
  const { prepare, provider, service } = fixture();
  provider.baseUrl.mockReturnValue(url);
  await expect(prepare('env')).rejects.toThrow('Retry preparation');
  expect(service.create).not.toHaveBeenCalled();
});

it('keeps secrets out of failures and logs, including timeouts and invalid variables', async () => {
  const { prepare, service, provider } = fixture();
  const logs = ['error', 'warn', 'log', 'info'].map((key) =>
    vi.spyOn(console, key as 'log').mockImplementation(() => {}),
  );
  provider.issue
    .mockRejectedValueOnce(new Error(secret))
    .mockResolvedValueOnce({ ...envs, 'invalid-name': secret })
    .mockImplementationOnce(() => new Promise(() => {}));
  for (let i = 0; i < 3; i++) {
    if (i === 2) vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    await expect(prepare('env')).rejects.toMatchObject({
      status: 503,
      message: 'Project model unavailable. Retry preparation.',
    });
  }
  expect(service.create).not.toHaveBeenCalled();
  expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(secret);
});

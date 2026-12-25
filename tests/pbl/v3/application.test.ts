import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InstalledProject } from '@/lib/server/pbl-v3/catalog';
import { APPLICATION_SOURCE_HEADER } from '@/lib/pbl/v3/application';
import { POST } from '@/app/api/pbl/v3/application/route';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { LearningStore } from '@/lib/server/pbl-v3/store';
import { SandboxService } from '@/lib/server/sandbox/service';
interface StudyFixture {
  id: string;
  owner_id: string;
  environment_id: string;
  revision: number;
  evaluation: Record<string, never> | null;
  state: { status: string };
  released?: boolean;
}
interface RunFixture {
  environmentId: string;
  epoch: number;
  commandId: string;
  sourceHash: string;
  startedAt: string;
  launchSequence?: number;
}
interface ReceiptFixture {
  hash: string;
  result: RunFixture;
}

vi.mock('server-only', () => ({}));
vi.mock('@/lib/server/identity/with-owner', () => ({
  withRequestOwner: async (
    _request: Request,
    handle: (principal: OwnerPrincipal, headers: Headers) => Promise<Response>,
  ) => handle(owner, new Headers()),
}));
const mock = vi.hoisted(() => ({
  row: {} as StudyFixture,
  receipts: new Map<string, ReceiptFixture>(),
  project: {} as Pick<InstalledProject, 'application'>,
  busy: false,
  epoch: 0,
  sourceSequence: '0',
  state: 'running',
  starts: [] as string[],
  exclusive: vi.fn(),
  activity: vi.fn(),
  writer: vi.fn(),
  stop: vi.fn(),
  idle: vi.fn(),
  scope: vi.fn(),
  command: vi.fn(),
  observe: vi.fn(),
  grant: vi.fn(),
  assertObservation: vi.fn(),
  touchEnvironment: vi.fn(),
  dispatchApplication: vi.fn(),
  paths: ['app.py'],
  files: { 'app.py': 'pass\n' } as Record<string, string>,
}));
vi.mock('@/lib/server/pbl-v3/store', () => ({
  LearningStore: {
    open: async () => ({
      get: async (id: string, owner: string) => {
        if (id !== mock.row.id || owner !== mock.row.owner_id) throw Error('not found');
        return mock.row;
      },
      exclusive: mock.exclusive,
      recordActivity: mock.activity,
      markWorkspaceWriter: mock.writer,
      pool: {
        query: async (sql: string, args: string[]) => {
          if (sql.includes('FROM pbl_v3_evidence')) return { rows: [{ id: mock.sourceSequence }] };
          if (sql.startsWith('SELECT id FROM sandbox_commands'))
            return { rows: mock.starts.includes(args[1]) ? [{ id: args[1] }] : [] };
          if (sql.startsWith('INSERT')) {
            const result = JSON.parse(args[3]);
            if (sql.includes('launchSequence'))
              result.launchSequence =
                Math.max(
                  0,
                  ...[...mock.receipts.values()].map((r) => r.result.launchSequence ?? 0),
                ) + 1;
            mock.receipts.set(args[1], { hash: args[2], result });
            return { rows: [] };
          }
          if (sql.includes('id LIKE'))
            return {
              rows: [...mock.receipts.values()]
                .filter((r) => r.result.environmentId === args[1])
                .sort(
                  (a, b) =>
                    (sql.includes('launchSequence')
                      ? (b.result.launchSequence ?? 0) - (a.result.launchSequence ?? 0)
                      : 0) || b.result.startedAt.localeCompare(a.result.startedAt),
                )
                .slice(0, 1),
            };
          return { rows: [mock.receipts.get(args[1])].filter(Boolean) };
        },
      },
    }),
  },
}));
const service = {
  get: async () => ({ state: 'running', workspaceReady: true }),
  workspaceEpoch: async () => mock.epoch,
  stopApplications: mock.stop,
  assertWorkspaceIdle: mock.idle,
  startApplicationCommand: async (_id: string, body: { requestId: string }) => {
    mock.starts.push(body.requestId);
    return { state: mock.state };
  },
  prepareApplicationCommand: async (_id: string, body: { requestId: string }) => {
    mock.starts.push(body.requestId);
    return mock.dispatchApplication;
  },
  command: mock.command,
  observeApplication: mock.observe,
  assertApplicationObservation: mock.assertObservation,
  preview: mock.grant,
};
vi.mock('@/lib/server/sandbox/service', () => ({
  SandboxService: { forOwner: async () => service },
}));
vi.mock('@/lib/server/sandbox/preview', () => ({ previewConfig: () => ({}) }));
vi.mock('@/lib/server/sandbox/managed-workspace', () => ({
  learningWorkspaceId: (id: string) => 'pbl-' + id,
  withLearningWorkspaceAccess: async (scope: unknown, run: () => Promise<unknown>) => {
    mock.scope(scope);
    return run();
  },
}));
vi.mock('@/lib/server/pbl-v3/runtime', () => ({
  busy: async () => mock.busy,
  projectFor: () => mock.project,
  readFiles: async () => mock.files,
  requireEnvironment: (row: StudyFixture) => row.environment_id,
  stageKey: () => 'sample:0',
}));
vi.mock('@/lib/server/pbl-v3/environment', () => ({
  assertEnvironmentReady: vi.fn(),
  assertEnvironmentWritable: async () => {
    if (mock.row.released) throw Error('Environment released');
  },
  touchEnvironment: mock.touchEnvironment,
  environmentReleaseCommitted: (row: StudyFixture) => !!row.released,
}));
vi.mock('@/lib/server/pbl-v3/workspace-files', () => ({ projectFiles: async () => mock.paths }));
import {
  applicationRequest,
  applicationFingerprint,
  applicationProbeCommand,
  assertLearningPreview,
  inspectApplication,
  recordLearningPreviewActivity,
} from '@/lib/server/pbl-v3/application';

// Some tests below run the sandbox's own shell and Python scripts, which target
// the Linux sandbox. Windows has no `/bin/sh` or `python3` to run them with.
const onWindows = process.platform === 'win32';

const study = '12345678-1234-4234-8234-123456789012',
  env = '12345678-1234-4234-8234-123456789013';
const request = (action = 'open', id = '12345678-1234-4234-8234-123456789014') => ({
  studyId: study,
  id,
  environmentId: env,
  revision: 0,
  epoch: 0,
  action,
});
const owner: OwnerPrincipal = {
  ownerId: 'owner',
  kind: 'user',
  assurance: 'verified',
  roles: new Set(),
};
beforeEach(() => {
  vi.clearAllMocks();
  mock.receipts.clear();
  mock.starts = [];
  mock.epoch = 0;
  mock.busy = false;
  mock.sourceSequence = '0';
  mock.state = 'running';
  mock.paths = ['app.py'];
  mock.files = { 'app.py': 'pass\n' };
  mock.row = {
    id: study,
    owner_id: 'owner',
    environment_id: env,
    revision: 0,
    evaluation: null,
    state: { status: 'active' },
  };
  mock.project = {
    application: {
      title: 'Sample',
      description: 'A sample',
      argv: ['python3', 'app.py'],
      port: 8000,
      healthPath: '/health',
    },
  };
  mock.exclusive.mockImplementation(async (_id: string, run: () => Promise<unknown>) => run());
  mock.grant
    .mockReset()
    .mockResolvedValue({ url: 'http://isolated.localhost/preview', expiresAt: Date.now() + 1000 });
  mock.observe.mockImplementation(async () =>
    JSON.stringify({ sourceHash: applicationFingerprint(mock.files), httpStatus: 200 }),
  );
  mock.touchEnvironment.mockReset().mockResolvedValue({ state: 'running', workspaceReady: true });
  mock.dispatchApplication.mockReset().mockResolvedValue({ state: 'running' });
  mock.command.mockImplementation(async () => ({
    state: mock.state,
    stdout: '',
    stderr: '',
    exitCode: null,
  }));
});

describe('declared project applications', () => {
  it('releases the study lock before dispatching a reserved standalone application', async () => {
    mock.project.application!.frontendPath = 'src/web/index.html';
    let locked = false;
    mock.exclusive.mockImplementation(async (_id: string, run: () => Promise<unknown>) => {
      if (locked) throw Error('study lock busy');
      locked = true;
      try {
        return await run();
      } finally {
        locked = false;
      }
    });
    let start!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      start = resolve;
    });
    let finish!: () => void;
    mock.dispatchApplication.mockImplementationOnce(async () => {
      start();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const launch = applicationRequest(owner, request());
    const rejected = expect(launch).rejects.toMatchObject({ reason: 'PROGRESS_CHANGED' });
    await dispatched;
    try {
      expect(mock.starts).toEqual([request().id]);
      await mock.exclusive(study, async () => {
        mock.row = { ...mock.row, revision: mock.row.revision + 1 };
      });
    } finally {
      finish();
    }
    await rejected;
  });

  it('admits teaching work during a standalone lease check and refuses the stale launch', async () => {
    mock.project.application!.frontendPath = 'src/web/index.html';
    let entered!: () => void;
    const checking = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let finish!: () => void;
    mock.touchEnvironment.mockImplementationOnce(async () => {
      entered();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { state: 'running', workspaceReady: true };
    });
    const launch = applicationRequest(owner, request());
    const rejected = expect(launch).rejects.toMatchObject({ reason: 'PROGRESS_CHANGED' });
    await checking;
    try {
      expect(mock.exclusive).not.toHaveBeenCalled();
      await mock.exclusive(study, async () => {
        mock.row = { ...mock.row, revision: mock.row.revision + 1 };
      });
    } finally {
      finish();
    }
    await rejected;
    expect(mock.starts).toEqual([]);
    expect(mock.writer).not.toHaveBeenCalled();
  });

  it.each(['status', 'open'])(
    'keeps the study lock available while a standalone %s probe waits',
    async (action) => {
      mock.project.application!.frontendPath = 'src/web/index.html';
      if (action === 'status') await applicationRequest(owner, request());
      let locked = false;
      mock.exclusive.mockImplementation(async (_id: string, run: () => Promise<unknown>) => {
        if (locked) throw Error('study lock busy');
        locked = true;
        try {
          return await run();
        } finally {
          locked = false;
        }
      });
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      let release!: (body: string) => void;
      mock.observe.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            release = resolve;
            enter();
          }),
      );
      const observing = applicationRequest(owner, request(action));
      await Promise.race([entered, observing]);
      try {
        await expect(mock.exclusive(study, async () => 'learner can proceed')).resolves.toBe(
          'learner can proceed',
        );
      } finally {
        release(
          JSON.stringify({ sourceHash: applicationFingerprint(mock.files), httpStatus: 200 }),
        );
      }
      await expect(observing).resolves.toMatchObject({ state: 'running' });
    },
  );

  it.each(['revision', 'epoch', 'stopped', 'replacement', 'assessment', 'release'] as const)(
    'discards a standalone probe result when %s changes while it is running',
    async (change) => {
      mock.project.application!.frontendPath = 'src/web/index.html';
      await applicationRequest(owner, request());
      mock.observe.mockImplementationOnce(async () => {
        if (change === 'revision') mock.row.revision++;
        if (change === 'epoch') mock.epoch++;
        if (change === 'stopped') mock.state = 'exited';
        if (change === 'assessment') mock.row.evaluation = {};
        if (change === 'release') mock.row.released = true;
        if (change === 'replacement') {
          const original = [...mock.receipts.values()][0]!;
          mock.receipts.set('application:new', {
            ...original,
            result: { ...original.result, commandId: 'new', launchSequence: 2 },
          });
        }
        return JSON.stringify({ sourceHash: 'new-source', httpStatus: 200 });
      });
      if (change === 'release')
        await expect(applicationRequest(owner, request('status'))).rejects.toThrow();
      else
        await expect(applicationRequest(owner, request('status'))).rejects.toMatchObject({
          status: 409,
        });
    },
  );
  it.each(['reset', 'environment changed'] as const)(
    'discards a process-served preview probe after the classroom is %s',
    async (change) => {
      await applicationRequest(owner, request());
      mock.observe.mockImplementationOnce(async () => {
        mock.row =
          change === 'reset'
            ? { ...mock.row, id: 'another study' }
            : { ...mock.row, environment_id: 'another environment' };
        return JSON.stringify({ sourceHash: 'new-source', httpStatus: 200 });
      });
      const status = applicationRequest(owner, request('status'));
      if (change === 'reset') await expect(status).rejects.toThrow('not found');
      else await expect(status).rejects.toMatchObject({ reason: 'PROGRESS_CHANGED' });
    },
  );
  it('rejects apparently healthy status when a source writer has not published its revision', async () => {
    mock.project.application!.frontendPath = 'src/web/index.html';
    await applicationRequest(owner, request());
    const busy = { status: 409, reason: 'ENVIRONMENT_BUSY' };
    mock.assertObservation.mockRejectedValueOnce(busy);
    await expect(applicationRequest(owner, request('status'))).rejects.toMatchObject(busy);
    expect(mock.row.revision).toBe(request().revision);
    expect(mock.assertObservation).toHaveBeenLastCalledWith(env, mock.epoch, mock.starts[0]);
  });
  it('checks shutdown-created source paths before recording or dispatching a new writer', async () => {
    mock.stop.mockImplementationOnce(async () => {
      mock.files = Object.fromEntries(
        Array.from({ length: 256 }, (_, i) => [`src/${'x'.repeat(230)}${i}.py`, 'pass\n']),
      );
    });
    await expect(applicationRequest(owner, request('restart'))).rejects.toThrow('32 KiB');
    expect(mock.starts).toEqual([]);
    expect(mock.receipts.size).toBe(0);
    expect(mock.writer).not.toHaveBeenCalled();
  });
  it.each(['open', 'restart'])(
    'checks the current source-path budget before %s dispatch',
    async (action) => {
      mock.paths = Array.from({ length: 256 }, (_, i) => `src/${'x'.repeat(230)}${i}.py`);
      await expect(applicationRequest(owner, request(action))).rejects.toThrow('32 KiB');
      expect(mock.starts).toEqual([]);
      expect(mock.receipts.size).toBe(0);
      expect(mock.writer).not.toHaveBeenCalled();
      expect(mock.stop).not.toHaveBeenCalled();
      expect(mock.activity).not.toHaveBeenCalled();
      mock.paths = ['app.py'];
      await expect(applicationRequest(owner, request(action))).resolves.toMatchObject({
        state: 'running',
        preview: expect.any(Object),
      });
    },
  );
  it('does not stop a replacement run for a stale application stop', async () => {
    await applicationRequest(owner, request());
    vi.clearAllMocks();
    await expect(
      applicationRequest(owner, { ...request('stop'), runId: study }),
    ).rejects.toMatchObject({
      reason: 'PROGRESS_CHANGED',
    });
    expect(mock.stop).not.toHaveBeenCalled();
    await expect(
      applicationRequest(owner, { ...request('stop'), runId: request().id }),
    ).resolves.toMatchObject({
      state: 'stopped',
    });
    expect(mock.stop).toHaveBeenCalledOnce();
  });
  it('leaves an existing application intact on an oversized restart and still permits stopping it', async () => {
    await applicationRequest(owner, request());
    vi.clearAllMocks();
    mock.paths = Array.from({ length: 256 }, (_, i) => `src/${'x'.repeat(230)}${i}.py`);
    await expect(applicationRequest(owner, request('restart', study))).rejects.toThrow('32 KiB');
    expect(mock.starts).toEqual([request().id]);
    expect(mock.receipts.size).toBe(1);
    expect(mock.writer).not.toHaveBeenCalled();
    expect(mock.stop).not.toHaveBeenCalled();
    await expect(applicationRequest(owner, request('stop', study))).resolves.toMatchObject({
      state: 'stopped',
    });
    expect(mock.stop).toHaveBeenCalledTimes(1);
  });
  it('refuses wrong owners, stale bindings, stopped epochs, undeclared apps and busy assessments before dispatch', async () => {
    await expect(applicationRequest({ ...owner, ownerId: 'other' }, request())).rejects.toThrow(
      'not found',
    );
    await expect(
      applicationRequest(owner, { ...request(), environmentId: study }),
    ).rejects.toMatchObject({ reason: 'PROGRESS_CHANGED' });
    mock.epoch = 1;
    await expect(applicationRequest(owner, request())).rejects.toMatchObject({
      reason: 'WORKSPACE_STOPPED',
    });
    mock.epoch = 0;
    mock.row.evaluation = {};
    await expect(applicationRequest(owner, request())).rejects.toMatchObject({
      reason: 'STUDY_BUSY',
    });
    mock.row.evaluation = null;
    mock.project.application = undefined;
    await expect(applicationRequest(owner, request())).rejects.toThrow('does not declare');
    expect(mock.starts).toEqual([]);
  });
  it('keeps a durable start receipt and reuses the same command after a lost acknowledgement', async () => {
    const first = await applicationRequest(owner, request());
    expect(first).toMatchObject({
      state: 'running',
      sourceChanged: false,
      preview: { url: expect.stringContaining('isolated') },
    });
    await applicationRequest(owner, request());
    expect(mock.starts).toEqual([request().id, request().id]);
    expect(mock.receipts.size).toBe(1);
    expect(mock.writer).toHaveBeenCalledTimes(2);
    expect(mock.writer.mock.invocationCallOrder[0]).toBeLessThan(
      mock.activity.mock.invocationCallOrder[0],
    );
    expect(mock.scope).toHaveBeenCalledWith(
      expect.objectContaining({
        operations: ['command', 'preview'],
        environmentIds: expect.any(Function),
      }),
    );
    await expect(applicationRequest(owner, { ...request(), action: 'restart' })).rejects.toThrow(
      'reused',
    );
  });
  it('recovers a committed intent that never reserved or dispatched a command', async () => {
    mock.receipts.set('application:old', {
      hash: 'old',
      result: {
        environmentId: env,
        epoch: 0,
        commandId: study,
        sourceHash: 'old',
        startedAt: new Date().toISOString(),
      },
    });
    expect(await applicationRequest(owner, request('status'))).toMatchObject({
      state: 'stopped',
      commandState: 'not-started',
    });
    expect(mock.command).not.toHaveBeenCalled();
    await expect(applicationRequest(owner, request())).resolves.toMatchObject({ state: 'running' });
    expect(mock.starts).toEqual([request().id]);
  });
  it('does not restart for diagnostics, and permits trying the application after project completion', async () => {
    mock.row.state.status = 'completed';
    await applicationRequest(owner, request());
    const count = mock.starts.length;
    const result = await applicationRequest(owner, request('status'));
    expect(result).not.toHaveProperty('preview');
    expect(mock.starts).toHaveLength(count);
    expect(mock.activity).toHaveBeenCalledTimes(1);
  });
  it('renews the embedded grant only for the displayed run and saved sources without touching the learner or compute lease', async () => {
    const runId = request().id;
    await applicationRequest(owner, request());
    vi.clearAllMocks();
    const renew = { ...request('renew', study), runId };
    await expect(applicationRequest(owner, renew, '0')).resolves.toMatchObject({
      state: 'running',
      runId,
      preview: expect.any(Object),
    });
    expect(mock.assertObservation).toHaveBeenCalledWith(env, 0, runId);
    mock.grant.mockClear();
    await expect(applicationRequest(owner, { ...renew, runId: env }, '0')).rejects.toMatchObject({
      reason: 'PROGRESS_CHANGED',
    });
    await expect(applicationRequest(owner, renew, '1')).rejects.toMatchObject({
      reason: 'PROGRESS_CHANGED',
    });
    mock.files['app.py'] += '# changed';
    await expect(applicationRequest(owner, renew, '0')).rejects.toMatchObject({
      reason: 'PROGRESS_CHANGED',
    });
    mock.epoch++;
    await expect(applicationRequest(owner, renew, '0')).rejects.toMatchObject({
      reason: 'WORKSPACE_STOPPED',
    });
    mock.row.released = true;
    await expect(applicationRequest(owner, renew, '0')).rejects.toThrow('Environment released');
    expect(mock.grant).not.toHaveBeenCalled();
    expect(mock.starts).toEqual([runId]);
    expect(mock.stop).not.toHaveBeenCalled();
    expect(mock.activity).not.toHaveBeenCalled();
    expect(mock.touchEnvironment).not.toHaveBeenCalled();
  });
  it('binds document grants and status to the actual run across reopens and a same-source restart', async () => {
    const first = request();
    const running = { state: 'running', runId: first.id };
    await expect(applicationRequest(owner, first)).resolves.toMatchObject(running);
    await expect(applicationRequest(owner, request('open', env))).resolves.toMatchObject(running);
    await expect(applicationRequest(owner, request('status'))).resolves.toMatchObject(running);
    const store = await LearningStore.open();
    const diagnostics = await inspectApplication(
      store,
      await store.get(study, owner.ownerId),
      await SandboxService.forOwner(owner),
    );
    expect(diagnostics.state).toBe('running');
    expect(diagnostics).not.toHaveProperty('runId');
    expect(mock.starts).toEqual([first.id]);
    const replacement = { state: 'running', runId: study };
    await expect(applicationRequest(owner, request('restart', study))).resolves.toMatchObject(
      replacement,
    );
    // An old receipt can only describe the currently running replacement.
    await expect(applicationRequest(owner, first)).resolves.toMatchObject(replacement);
    await expect(applicationRequest(owner, request('status'))).resolves.toMatchObject(replacement);
    expect(mock.starts).toEqual([request().id, study]);
  });
  it.each([0, -60_000])(
    'keeps the newest launch when the application clock changes by %s ms',
    async (clockChange) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const time = Date.parse('2026-10-29T00:00:00Z');
        vi.setSystemTime(time);
        await applicationRequest(owner, request());
        mock.command.mockImplementation(async (_env, id) => ({
          state: id === request().id ? 'cancelled' : 'running',
          stdout: '',
          stderr: '',
          exitCode: id === request().id ? -15 : null,
        }));
        vi.setSystemTime(time + clockChange);
        await expect(applicationRequest(owner, request('restart', study))).resolves.toMatchObject({
          state: 'running',
          preview: expect.any(Object),
        });
        await applicationRequest(owner, request('status'));
        // An old retry must observe the new run without dispatching the old one.
        await applicationRequest(owner, request());
        await applicationRequest(owner, request('open', env));
        expect(mock.command).toHaveBeenLastCalledWith(env, study, undefined);
        expect(mock.starts).toEqual([request().id, study]);
        expect([...mock.receipts.values()].map((r) => r.result.launchSequence)).toEqual([1, 2]);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it('authorizes gateway access only for the current owner, binding and declared port', async () => {
    await expect(
      assertLearningPreview('owner', 'pbl-' + study, env, 8000),
    ).resolves.toBeUndefined();
    await expect(assertLearningPreview('owner', 'pbl-' + study, env, 9000)).rejects.toThrow(
      'revoked',
    );
    await expect(assertLearningPreview('owner', 'pbl-' + study, study, 8000)).rejects.toThrow(
      'revoked',
    );
    mock.row.released = true;
    await expect(assertLearningPreview('owner', 'pbl-' + study, env, 8000)).rejects.toThrow(
      'revoked',
    );
  });
  it('records preview input only after checking the current binding; passive authorization is not activity', async () => {
    await assertLearningPreview('owner', 'pbl-' + study, env, 8000);
    expect(mock.activity).not.toHaveBeenCalled();
    await recordLearningPreviewActivity('owner', 'pbl-' + study, env, 8000);
    expect(mock.activity).toHaveBeenCalledWith(study, 'owner');
    mock.row.released = true;
    await expect(recordLearningPreviewActivity('owner', 'pbl-' + study, env, 8000)).rejects.toThrow(
      'revoked',
    );
    expect(mock.activity).toHaveBeenCalledTimes(1);
  });
  it('uses a bounded loopback-only GET and compares the exact saved-source fingerprint', (ctx) => {
    if (onWindows) return ctx.skip();
    const dir = mkdtempSync(join(tmpdir(), 'pbl-app-probe-'));
    try {
      const files = { 'app.py': 'print("hello")\n', 'notes.txt': 'Hello 世界\n' };
      for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
      // Neither cwd nor PYTHONPATH can turn an observation into workspace code execution.
      for (const moduleName of ['json', 'hashlib', 'pathlib', 'base64', 'urllib'])
        writeFileSync(
          join(dir, moduleName + '.py'),
          "open('imported-untrusted-module', 'w').write('bad')\nraise RuntimeError('shadowed')\n",
        );
      const command = applicationProbeCommand(Object.keys(files).sort(), 65534, '/health');
      const output = JSON.parse(
        execFileSync('/bin/sh', ['-c', command], {
          cwd: dir,
          encoding: 'utf8',
          timeout: 5000,
          env: { ...process.env, PYTHONPATH: dir },
        }),
      );
      expect(output.sourceHash).toBe(applicationFingerprint(files));
      expect(output.httpStatus).toBeUndefined();
      expect(existsSync(join(dir, 'imported-untrusted-module'))).toBe(false);
      expect(existsSync(join(dir, '__pycache__'))).toBe(false);
      expect(command).toContain('NoRedirect');
      expect(command).not.toContain('POST');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('keeps planning text out of the application source fingerprint', () => {
  const source = { 'PLAN.md': 'old plan', 'src/app.py': 'print(1)', 'data.txt': 'runtime data' };
  expect(applicationFingerprint(source)).toBe(
    applicationFingerprint({ ...source, 'PLAN.md': 'new plan' }),
  );
  expect(applicationFingerprint(source)).not.toBe(
    applicationFingerprint({ ...source, 'src/app.py': 'print(2)' }),
  );
  expect(applicationFingerprint(source)).not.toBe(
    applicationFingerprint({ ...source, 'data.txt': 'changed runtime data' }),
  );
});

it('allows restart during a read-only reply and defers to a real workspace writer before stopping the running app', async () => {
  mock.busy = true;
  await expect(applicationRequest(owner, request())).resolves.toMatchObject({ state: 'running' });
  const replacement = request('restart', env);
  await expect(applicationRequest(owner, replacement)).resolves.toMatchObject({
    state: 'running',
    runId: env,
  });
  const stops = mock.stop.mock.calls.length;
  mock.idle.mockRejectedValueOnce(
    Object.assign(Error('Writer active'), { reason: 'WORKSPACE_COMMAND_ACTIVE' }),
  );
  await expect(applicationRequest(owner, request('restart', study))).rejects.toMatchObject({
    reason: 'WORKSPACE_COMMAND_ACTIVE',
  });
  expect(mock.stop).toHaveBeenCalledTimes(stops);
  expect(mock.starts).toEqual([request().id, env]);
});

it('reconciles a changed saved version exactly once across independent open requests', async () => {
  const first = request();
  await applicationRequest(owner, first);
  mock.files['app.py'] = 'print(2)\n';
  await expect(applicationRequest(owner, request('open', env))).resolves.toMatchObject({
    runId: env,
  });
  await expect(applicationRequest(owner, request('open', study))).resolves.toMatchObject({
    runId: env,
  });
  expect(mock.starts).toEqual([first.id, env]);
});

it('keeps the same open across a teaching revision, while rejecting a superseded source sequence', async () => {
  mock.sourceSequence = '42';
  mock.row.revision++;
  const open = request();
  await expect(applicationRequest(owner, open, '42')).resolves.toMatchObject({ state: 'running' });
  mock.sourceSequence = '43';
  await expect(
    applicationRequest(owner, { ...open, action: 'restart', id: env }, '42'),
  ).rejects.toMatchObject({ reason: 'PROGRESS_CHANGED' });
  expect(mock.starts).toHaveLength(1);
});

it('discards a process-served document grant if another run supersedes it while the grant is being issued', async () => {
  mock.grant.mockImplementationOnce(async () => {
    const original = [...mock.receipts.values()][0]!;
    mock.receipts.set('application:newer', {
      ...original,
      result: { ...original.result, commandId: env, launchSequence: 2 },
    });
    return { url: 'http://isolated.localhost/stale', expiresAt: Date.now() + 1000 };
  });
  await expect(applicationRequest(owner, request())).rejects.toMatchObject({
    reason: 'PROGRESS_CHANGED',
  });
  expect(mock.grant).toHaveBeenCalledOnce();
});

it('accepts the source fence on the wire without changing the strict request body or legacy receipt hash', async () => {
  const post = (sequence?: string) =>
    POST(
      new Request('http://localhost/api/pbl/v3/application', {
        method: 'POST',
        headers: {
          'x-openmaic-sandbox': '1',
          'content-type': 'application/json',
          origin: 'http://localhost',
          ...(sequence === undefined ? {} : { [APPLICATION_SOURCE_HEADER]: sequence }),
        },
        body: JSON.stringify(request()),
      }),
    );
  // A launch originally admitted by an old replica is retriable with a new client.
  expect((await post()).status).toBe(200);
  mock.row.revision++;
  expect((await post()).status).toBe(409);
  expect((await post('0')).status).toBe(200);
  expect((await post('invalid')).status).toBe(400);
  expect((await post('2')).status).toBe(409);
  expect(mock.receipts.size).toBe(1);
});

it('identifies the current cancelled process when an older open receipt is replayed', async () => {
  const first = request();
  await applicationRequest(owner, first);
  const replacement = request('restart', study);
  await applicationRequest(owner, replacement);
  mock.command.mockResolvedValue({ state: 'cancelled', exitCode: -15, stdout: '', stderr: '' });
  await expect(applicationRequest(owner, first)).resolves.toMatchObject({
    state: 'stopped',
    commandState: 'cancelled',
    cancelledRunId: replacement.id,
  });
  expect(mock.starts).toEqual([first.id, replacement.id]);
});

it('rejects replay of a source-bound launch receipt with a newer source sequence', async () => {
  const open = request();
  await applicationRequest(owner, open, '0');
  mock.sourceSequence = '1';
  await expect(applicationRequest(owner, open, '1')).rejects.toThrow('reused');
  expect(mock.starts).toHaveLength(1);
});

it('withholds a document whose serving run is already behind the saved source at launch confirmation', async () => {
  mock.observe.mockResolvedValue(
    JSON.stringify({ sourceHash: 'changed-during-launch', httpStatus: 200 }),
  );
  await expect(applicationRequest(owner, request())).rejects.toMatchObject({
    reason: 'PROGRESS_CHANGED',
  });
  expect(mock.grant).not.toHaveBeenCalled();
  await expect(applicationRequest(owner, request('status'))).resolves.toMatchObject({
    state: 'running',
    sourceChanged: true,
  });
});

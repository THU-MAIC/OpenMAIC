import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { SandboxService } from '@/lib/server/sandbox/service';
import { MAX_COMMAND_BYTES } from '@/lib/sandbox/types';
import {
  assertWorkspaceMutation,
  learningWorkspaceId,
  withLearningWorkspaceAccess,
} from '@/lib/server/sandbox/managed-workspace';

const id = '12345678-1234-1234-1234-123456789012';
const retired = '12345678-1234-1234-1234-123456789013';
const workspaceId = learningWorkspaceId(id);
const config = { fingerprint: 'config', lifetimeMs: 300000 };
let workspace: string;
let content: string;
const provider = {
  readText: vi.fn(),
  writeText: vi.fn(),
  startCommand: vi.fn(),
  prepareAssessmentCommand: vi.fn(),
};
const store = {
  get: vi.fn(),
  exclusive: vi.fn(),
  listCommands: vi.fn(),
  listTerminals: vi.fn(),
  command: vi.fn(),
  reserveCommand: vi.fn(),
  saveCommand: vi.fn(),
};
const service = (testProvider: object = provider) =>
  Reflect.construct(SandboxService, ['owner', config, store, testProvider]) as SandboxService;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const access = <T>(run: () => Promise<T>) =>
  withLearningWorkspaceAccess(
    {
      ownerId: 'owner',
      workspaceId,
      environmentIds: () => [id],
      operations: ['write'],
    },
    run,
  );
beforeEach(() => {
  vi.resetAllMocks();
  workspace = workspaceId;
  content = 'reviewed';
  store.get.mockImplementation(async (owner, environment) => {
    if (owner !== 'owner' || ![id, retired].includes(environment)) throw new Error('not found');
    return {
      id: environment,
      owner_id: owner,
      workspace_id: workspace,
      connection_fingerprint: 'config',
      state: 'running',
      resource_id: 'resource',
      workspace_ready: true,
    };
  });
  store.exclusive.mockImplementation(async (_id, run) => run(vi.fn()));
  store.listCommands.mockResolvedValue([]);
  store.listTerminals.mockResolvedValue([]);
  provider.readText.mockImplementation(async () => content);
  provider.writeText.mockImplementation(async (_resource, _id, _path, text) => {
    content = text;
  });
});

describe('learning workspace service boundary', () => {
  it('keeps oversized assessment scripts host-only and records upload failure before dispatch', async () => {
    const s = service();
    const input = { requestId: id, command: 'x'.repeat(MAX_COMMAND_BYTES + 1) };
    const execute = <T>(run: () => Promise<T>) =>
      withLearningWorkspaceAccess(
        {
          ownerId: 'owner',
          workspaceId,
          environmentIds: () => [id],
          operations: ['command'],
        },
        run,
      );
    await expect(execute(() => s.startCommand(id, input))).rejects.toThrow('32 KiB');
    expect(store.reserveCommand).not.toHaveBeenCalled();
    store.reserveCommand.mockResolvedValueOnce(true);
    provider.prepareAssessmentCommand.mockRejectedValueOnce(new Error('upload failed'));
    await expect(execute(() => s.startAssessmentCommand(id, input))).rejects.toThrow(
      'upload failed',
    );
    expect(store.saveCommand).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id,
        state: 'cancelled',
      }),
    );
    expect(provider.startCommand).not.toHaveBeenCalled();
  });

  it('fences the fixed observation at dispatch with its workspace scope, generation and teaching lease', async () => {
    const row = await store.get('owner', id);
    store.get.mockResolvedValue({ ...row, preview_epoch: 3 });
    const probe = vi.fn().mockResolvedValue('observation');
    const sandbox = service({ observeApplication: probe });
    const inspect = (epoch = 3) => sandbox.observeApplication(id, epoch, ['app.py'], 8000, '/');
    const dispatch = vi.fn(async () => {
      throw new Error('lease expired');
    });
    const scope = {
      ownerId: 'owner',
      workspaceId,
      environmentIds: () => [id],
      operations: ['command'] as const,
    };
    await expect(inspect()).rejects.toMatchObject({ code: 'PBL_WORKSPACE_MANAGED' });
    await expect(withLearningWorkspaceAccess(scope, () => inspect(2))).rejects.toMatchObject({
      reason: 'WORKSPACE_STOPPED',
    });
    await expect(
      withLearningWorkspaceAccess({ ...scope, dispatch }, () => inspect()),
    ).rejects.toThrow('lease expired');
    expect(dispatch).toHaveBeenCalledOnce();
    expect(probe).not.toHaveBeenCalled();
    await expect(withLearningWorkspaceAccess(scope, () => inspect())).resolves.toBe('observation');
    expect(probe).toHaveBeenCalledOnce();
    expect(store.reserveCommand).not.toHaveBeenCalled();
  });

  it('quiesces registered applications before source evidence, but never treats cancellation as proof', async () => {
    const s = service();
    store.listCommands.mockResolvedValue([{ id, purpose: 'application' }]);
    const command = vi
      .spyOn(s, 'command')
      .mockResolvedValueOnce({
        id,
        state: 'running',
        stdout: '',
        stderr: '',
        exitCode: null,
        truncated: false,
      })
      .mockResolvedValue({
        id,
        state: 'cancelled',
        stdout: '',
        stderr: '',
        exitCode: -15,
        truncated: false,
      });
    const cancel = vi
      .spyOn(s, 'cancelCommand')
      .mockResolvedValue({ id, cancellationRequested: true });
    await expect(s.assertWorkspaceIdle(id)).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledWith(id, id);
    expect(command.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
  it('leaves identical saves running and checks real updates against application shutdown writes', async () => {
    const s = service();
    store.listCommands.mockResolvedValue([{ id, purpose: 'application' }]);
    let stopped = false;
    vi.spyOn(s, 'command').mockImplementation(async () => ({
      id,
      state: stopped ? 'cancelled' : 'running',
      stdout: '',
      stderr: '',
      exitCode: stopped ? -15 : null,
      truncated: false,
    }));
    vi.spyOn(s, 'cancelCommand').mockImplementation(async () => {
      content = 'application shutdown saved this';
      stopped = true;
      return { id, cancellationRequested: true };
    });
    const invalidate = vi.fn();
    await access(async () => {
      expect(
        await s.compareAndWriteText(id, 'PLAN.md', 'reviewed', hash('reviewed'), invalidate),
      ).toBe(false);
      expect(stopped).toBe(false);
      await expect(
        s.compareAndWriteText(id, 'PLAN.md', 'changed', hash('reviewed'), invalidate),
      ).rejects.toMatchObject({ reason: 'WORKSPACE_FILE_CONFLICT' });
      expect(content).toBe('application shutdown saved this');
      expect(invalidate).not.toHaveBeenCalled();
      expect(provider.writeText).not.toHaveBeenCalled();
      expect(
        await s.compareAndWriteText(id, 'PLAN.md', 'learner merged', hash(content), invalidate),
      ).toBe(true);
      expect(content).toBe('learner merged');
      expect(invalidate).toHaveBeenCalledTimes(1);
    });
  });
  it('does not auto-cancel ordinary commands or authorize an application without both host permissions', async () => {
    const s = service();
    store.listCommands.mockResolvedValue([{ id, purpose: null }]);
    vi.spyOn(s, 'command').mockResolvedValue({
      id,
      state: 'running',
      stdout: '',
      stderr: '',
      exitCode: null,
      truncated: false,
    });
    const cancel = vi.spyOn(s, 'cancelCommand');
    await expect(s.assertWorkspaceIdle(id)).rejects.toMatchObject({
      reason: 'WORKSPACE_COMMAND_ACTIVE',
    });
    expect(cancel).not.toHaveBeenCalled();
    await expect(
      s.startApplicationCommand(id, { requestId: id, command: 'python3 app.py' }, 0),
    ).rejects.toMatchObject({ code: 'PBL_WORKSPACE_MANAGED' });
  });
  it('blocks every generic mutation route, including grants, previews and pre-allocation workspace IDs', async () => {
    const s = service();
    const calls = [
      () => s.create(id, workspaceId),
      () => s.writeText(id, 'PLAN.md', 'bypass'),
      () => s.compareAndWriteText(id, 'PLAN.md', 'bypass', hash(content)),
      () => s.startCommand(id, { requestId: id, command: 'echo bypass > PLAN.md' }),
      () => s.createTerminal(id, { requestId: id }),
      () => s.updateTerminal(id, id, { action: 'input', data: 'echo bypass\n' }),
      () => s.desktopAction(id, { type: 'write', text: 'bypass' }),
      () => s.saveWorkspace(id, 0),
      () => s.restoreWorkspace(id),
      () => s.destroy(id),
      () => s.grantSession(id, 'ordinary-agent', true, true),
      () => s.preview(id, 3000),
      () => s.deleteSavedProject(workspaceId, 1),
    ];
    for (const run of calls)
      await expect(run()).rejects.toMatchObject({ code: 'PBL_WORKSPACE_MANAGED' });
    expect(provider.writeText).not.toHaveBeenCalled();
    expect(provider.startCommand).not.toHaveBeenCalled();
    expect(await s.readText(id, 'PLAN.md')).toBe('reviewed');
  });
  it('scopes permission to the owner, workspace, active environment and operation', async () => {
    await access(async () => {
      await service().writeText(id, 'PLAN.md', 'allowed');
      await expect(
        service().writeText(retired, 'PLAN.md', 'old environment'),
      ).rejects.toMatchObject({ code: 'PBL_WORKSPACE_MANAGED' });
      await expect(service().startCommand(id, {})).rejects.toMatchObject({
        code: 'PBL_WORKSPACE_MANAGED',
      });
      expect(() => assertWorkspaceMutation('other-owner', workspaceId, id, 'write')).toThrow(
        'learning project',
      );
      expect(() =>
        assertWorkspaceMutation('owner', learningWorkspaceId(retired), id, 'write'),
      ).toThrow('learning project');
    });
    await expect(service().writeText(id, 'PLAN.md', 'outside scope')).rejects.toThrow(
      'learning project',
    );
    expect(content).toBe('allowed');
  });
  it('revokes a scope from detached async continuations after its operation returns', async () => {
    let release!: () => void;
    let detached!: Promise<void>;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await access(async () => {
      detached = pending.then(() => service().writeText(id, 'PLAN.md', 'late'));
    });
    release();
    await expect(detached).rejects.toThrow('learning project');
  });
  it('retains ordinary workspace writes without any learning scope', async () => {
    workspace = 'ordinary-project';
    await service().writeText(id, 'main.py', 'ordinary');
    expect(content).toBe('ordinary');
  });
  it('validates the observed hash even for an identical save; no-op saves do not invalidate or write', async () => {
    const invalidate = vi.fn();
    await access(async () => {
      expect(
        await service().compareAndWriteText(id, 'PLAN.md', content, hash(content), invalidate),
      ).toBe(false);
      await expect(
        service().compareAndWriteText(id, 'PLAN.md', content, hash('stale'), invalidate),
      ).rejects.toThrow('changed');
    });
    expect(invalidate).not.toHaveBeenCalled();
    expect(provider.writeText).not.toHaveBeenCalled();
  });
  it('invalidates before a write with a lost acknowledgement; rejects before writing if invalidation fails', async () => {
    const events: string[] = [];
    provider.writeText.mockImplementationOnce(async () => {
      events.push('write');
      throw new Error('lost acknowledgement');
    });
    await access(async () => {
      await expect(
        service().compareAndWriteText(id, 'PLAN.md', 'new', hash(content), async () => {
          events.push('invalidate');
        }),
      ).rejects.toThrow('lost acknowledgement');
      await expect(
        service().compareAndWriteText(id, 'PLAN.md', 'new', hash(content), async () => {
          throw new Error('database unavailable');
        }),
      ).rejects.toThrow('database unavailable');
    });
    expect(events).toEqual(['invalidate', 'write']);
    expect(provider.writeText).toHaveBeenCalledTimes(1);
  });
  it('keeps the application running when a file-tree edit is already known to be invalid', async () => {
    const mutateFile = vi.fn();
    const files = {
      ...provider,
      mutateFile,
      listWorkspace: async () => [{ path: 'main.py' }, { path: 'taken.py' }],
    };
    const current = service(files);
    store.listCommands.mockResolvedValue([{ id, purpose: 'application' }]);
    const observed = vi.spyOn(current, 'command');
    const cancel = vi.spyOn(current, 'cancelCommand');
    const invalidate = vi.fn();
    await access(async () => {
      for (const edit of [
        { action: 'create', path: 'main.py' },
        { action: 'delete', path: 'main.py', expectedHash: hash('stale') },
        { action: 'rename', path: 'main.py', expectedHash: hash(content), destination: 'taken.py' },
      ] as const)
        await expect(current.mutateFile(id, edit, invalidate)).rejects.toMatchObject({
          reason: 'WORKSPACE_FILE_CONFLICT',
        });
      const unavailable = service({});
      await expect(
        unavailable.mutateFile(id, { action: 'create', path: 'new.py' }, invalidate),
      ).rejects.toMatchObject({
        code: 'SANDBOX_UNSUPPORTED',
      });
    });
    expect(observed).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(mutateFile).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    'rechecks a file-tree edit after application shutdown (source changed: %s)',
    async (changed) => {
      const mutateFile = vi.fn();
      const files = { ...provider, mutateFile, listWorkspace: async () => [{ path: 'main.py' }] };
      const current = service(files);
      store.listCommands.mockResolvedValue([{ id, purpose: 'application' }]);
      let stopped = false;
      vi.spyOn(current, 'command').mockImplementation(async () => ({
        id,
        state: stopped ? 'cancelled' : 'running',
        stdout: '',
        stderr: '',
        exitCode: null,
        truncated: false,
      }));
      const cancel = vi.spyOn(current, 'cancelCommand').mockImplementation(async () => {
        stopped = true;
        if (changed) content += '\n# changed on shutdown';
        return { id, cancellationRequested: true };
      });
      const invalidate = vi.fn();
      const edit = access(() =>
        current.mutateFile(
          id,
          { action: 'delete', path: 'main.py', expectedHash: hash(content) },
          invalidate,
        ),
      );
      if (changed) await expect(edit).rejects.toMatchObject({ reason: 'WORKSPACE_FILE_CONFLICT' });
      else await expect(edit).resolves.toEqual({ changed: true });
      expect(cancel).toHaveBeenCalledOnce();
      expect(invalidate).toHaveBeenCalledTimes(changed ? 0 : 1);
      expect(mutateFile).toHaveBeenCalledTimes(changed ? 0 : 1);
    },
  );
  it.each(['starting', 'running', 'unknown'])(
    'refuses evidence while a legacy command is %s',
    async (state) => {
      store.listCommands.mockResolvedValue([{ id }]);
      store.command.mockResolvedValue({ id, state });
      Object.assign(provider, { readCommand: vi.fn().mockResolvedValue({ id, state }) });
      Object.assign(store, { saveCommand: vi.fn() });
      await expect(service().assertWorkspaceIdle(id)).rejects.toThrow('Stop and collect');
    },
  );
  it.each(['write', 'compare', 'manage', 'command'] as const)(
    'rechecks a revoked scope immediately before %s provider dispatch',
    async (operation) => {
      const row = await store.get('owner', id);
      let release!: () => void;
      let entered = false;
      const pause = async () => {
        entered = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      };
      const mutateFile = vi.fn();
      const reserveCommand = vi.fn(async () => {
        await pause();
        return true;
      });
      const saveCommand = vi.fn();
      Object.assign(provider, {
        mutateFile,
        listWorkspace: vi.fn(async () => [{ path: 'PLAN.md' }]),
      });
      Object.assign(store, { reserveCommand, saveCommand });
      if (operation === 'write') {
        store.get.mockResolvedValueOnce(row).mockImplementationOnce(async () => {
          await pause();
          return row;
        });
      }
      const controller = new AbortController();
      let underlying!: Promise<unknown>;
      const scoped = withLearningWorkspaceAccess(
        {
          ownerId: 'owner',
          workspaceId,
          environmentIds: () => [id],
          operations: ['write', 'command'],
          signal: controller.signal,
        },
        () => {
          const current = service();
          underlying =
            operation === 'write'
              ? current.writeText(id, 'PLAN.md', 'late')
              : operation === 'compare'
                ? current.compareAndWriteText(id, 'PLAN.md', 'late', hash(content), pause)
                : operation === 'manage'
                  ? current.mutateFile(
                      id,
                      { action: 'delete', path: 'PLAN.md', expectedHash: hash(content) },
                      pause,
                    )
                  : current.startCommand(id, { requestId: retired, command: 'echo late' });
          void underlying.catch(() => {});
          return underlying;
        },
      ).catch((error) => error);
      await vi.waitFor(() => expect(entered).toBe(true));
      controller.abort();
      await scoped;
      release();
      await expect(underlying).rejects.toMatchObject({ code: 'PBL_WORKSPACE_MANAGED' });
      expect(provider.writeText).not.toHaveBeenCalled();
      expect(provider.startCommand).not.toHaveBeenCalled();
      expect(mutateFile).not.toHaveBeenCalled();
      if (operation === 'command')
        expect(saveCommand).toHaveBeenCalledWith(
          row,
          expect.objectContaining({ id: retired, state: 'cancelled' }),
        );
    },
  );
});

it('keeps read-only observation separate from strict assessment/checkpoint quiescence', async () => {
  const s = service();
  store.listCommands.mockResolvedValue([{ id, purpose: 'application' }]);
  let stopped = false;
  const command = vi.spyOn(s, 'command').mockImplementation(async () => ({
    id,
    state: stopped ? 'cancelled' : 'running',
    stdout: '',
    stderr: '',
    exitCode: stopped ? -15 : null,
    truncated: false,
  }));
  const cancel = vi.spyOn(s, 'cancelCommand').mockImplementation(async () => {
    stopped = true;
    return { id, cancellationRequested: true };
  });
  await s.assertWorkspaceIdle(id, undefined, { allowApplications: true });
  expect(cancel).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
  await s.assertWorkspaceIdle(id);
  expect(cancel).toHaveBeenCalledOnce();
  store.listCommands.mockResolvedValue([{ id, purpose: 'command' }]);
  stopped = false;
  await expect(
    s.assertWorkspaceIdle(id, undefined, { allowApplications: true }),
  ).rejects.toMatchObject({ reason: 'WORKSPACE_COMMAND_ACTIVE' });
});

it('preserves applications only for an explicitly scoped planning write', async () => {
  const s = service();
  store.listCommands.mockResolvedValue([{ id, purpose: 'application' }]);
  let stopped = false;
  vi.spyOn(s, 'command').mockImplementation(async () => ({
    id,
    state: stopped ? 'cancelled' : 'running',
    stdout: '',
    stderr: '',
    exitCode: stopped ? -15 : null,
    truncated: false,
  }));
  const cancel = vi.spyOn(s, 'cancelCommand').mockImplementation(async () => {
    stopped = true;
    return { id, cancellationRequested: true };
  });
  await withLearningWorkspaceAccess(
    {
      ownerId: 'owner',
      workspaceId,
      environmentIds: () => [id],
      operations: ['write'],
      preserveApplications: true,
    },
    async () => {
      expect(await s.compareAndWriteText(id, 'PLAN.md', 'new plan', hash(content))).toBe(true);
    },
  );
  expect(content).toBe('new plan');
  expect(cancel).not.toHaveBeenCalled();
  await access(() => s.compareAndWriteText(id, 'app.py', content, hash(content)));
  await expect(
    access(() => s.compareAndWriteText(id, 'app.py', 'new source', hash('older'))),
  ).rejects.toMatchObject({
    reason: 'WORKSPACE_FILE_CONFLICT',
  });
  expect(cancel).not.toHaveBeenCalled();
  await access(() => s.compareAndWriteText(id, 'app.py', 'new source', hash(content)));
  expect(cancel).toHaveBeenCalledOnce();
});

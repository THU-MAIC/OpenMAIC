import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';

import { startOrchestration } from '@/lib/pbl/v3/domain/orchestration/transition';
import { applicationFingerprint } from '@/lib/server/pbl-v3/application';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { digest } from '@/lib/server/pbl-v3/runtime';
import { LearningStore } from '@/lib/server/pbl-v3/store';
import { configurePersistenceHooks } from '@/lib/server/persistence-hooks';
import { resetPersistenceHooksForTests } from '@/lib/server/persistence-hooks/registry';
import { learningWorkspaceId } from '@/lib/server/sandbox/managed-workspace';
import { SandboxService } from '@/lib/server/sandbox/service';
import { SandboxStore } from '@/lib/server/sandbox/store';
import { readFrames } from '@/runtime/contract/generated/sdk';

import { bootKernel, framesUntil, type Kernel } from './_kernel';

const pty = vi.hoisted(() => ({
  input: vi.fn(),
  close: vi.fn(),
  mutate: vi.fn(),
  start: vi.fn(),
  cancel: vi.fn(),
  cancelled: new Set<string>(),
  probe: vi.fn(),
}));
vi.mock('@/lib/server/sandbox/settings', () => ({
  assertSandboxSettingsRevision: async () => {},
  resolvedSandboxConfig: async () => ({ fingerprint: 'test', lifetimeMs: 300_000 }),
}));
vi.mock('@/lib/server/sandbox/providers/e2b-compatible', () => ({
  E2BCompatibleSandboxProvider: class {
    startCommand = pty.start;
    async previewLifetime() {
      return Date.now() + 60_000;
    }
    async cancelCommand(resource: string, environment: string, id: string) {
      await pty.cancel(resource, environment, id);
      pty.cancelled.add(id);
    }
    observeApplication = pty.probe;
    async readCommand(_resource: string, _environment: string, id: string) {
      return {
        id,
        state: pty.cancelled.has(id) ? 'cancelled' : 'running',
        stdout: '',
        stderr: '',
        exitCode: null,
        truncated: false,
      };
    }
    mutateFile = pty.mutate;
    async listWorkspace() {
      return [{ path: 'src/demo.py' }];
    }
    async readText() {
      return 'original';
    }
    terminalInput = pty.input;
    closeTerminal = pty.close;
    async findTerminal() {
      return 42;
    }
    terminalStream() {
      return new Response(
        'data: {"type":"ready"}\n\ndata: {"type":"output","base64":"YQ=="}\n\ndata: {"type":"exit"}\n\n',
      ).body;
    }
  },
}));

describe.skipIf(!process.env.PG_CONTRACT_URL)('programming workspaces over the Runtime API', () => {
  const owner = 'workspace-owner';
  let kernel: Kernel;
  beforeAll(async () => {
    vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_TRANSPORT', 'sdk');
    vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', 'http://{id}.localhost:4999');
    vi.stubEnv('OPENMAIC_APP_ORIGIN', 'http://localhost:3000');
    vi.stubEnv('OPENMAIC_SECRET_KEY', randomUUID());
    vi.stubEnv('OPENMAIC_PREVIEW_GATEWAY_KEY', randomUUID());
    kernel = await bootKernel('kernel_pbl_workspace');
  }, 30_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await kernel?.close();
  });

  async function fixture(withTerminal = true, author = owner) {
    const client = kernel.as(owner);
    const { resource } = await kernel.as(author).createCourse({
      idempotencyKey: randomUUID(),
      body: { name: 'Programming' },
    });
    const project = installedProject({ id: 'greeting-python', version: '1.0.0' });
    const initial = startOrchestration(project.definition);
    initial.state.position.stageIndex = 3;
    initial.state.milestones[0]!.stageIndex = 3;
    const study = await (
      await LearningStore.open()
    ).create(
      {
        ownerId: owner,
        stageId: resource.id,
        sceneId: 'project',
        projectId: project.ref.id,
        version: project.ref.version,
      },
      initial,
    );
    const sandbox = await SandboxStore.open();
    const environmentId = randomUUID(),
      terminalId = randomUUID();
    const { row } = await sandbox.reserve({
      ownerId: owner,
      id: environmentId,
      workspaceId: learningWorkspaceId(study.id),
      profile: 'code',
      fingerprint: 'test',
      maxActive: 16,
      maxActiveTotal: 16,
    });
    await kernel.pool.query(
      "UPDATE sandbox_environments SET state='running', workspace_ready=true, resource_id=id WHERE id=$1",
      [environmentId],
    );
    await kernel.pool.query(
      'UPDATE pbl_v3_studies SET environment_id=$1,environment_checked_at=now() WHERE id=$2',
      [environmentId, study.id],
    );
    if (withTerminal) {
      await sandbox.reserveTerminal(row, terminalId, row.preview_epoch);
      await sandbox.setTerminal(row, terminalId, 'running', 42);
    }
    return {
      project,
      courseId: resource.id,
      id: study.id,
      client,
      environmentId,
      terminalId,
      revision: study.revision,
      epoch: row.preview_epoch,
    };
  }

  it('accepts keystrokes only once, without storing their content or replaying output', async () => {
    const { client, id, environmentId, terminalId, revision } = await fixture();
    expect(await client.getPblWorkspace({ id })).toMatchObject({
      canRun: true,
      terminals: [{ id: terminalId, state: 'running' }],
    });
    const body = { environmentId, terminalId, revision, data: 'hello terminal' };
    const input = { id, body, idempotencyKey: randomUUID() };
    await expect(kernel.as('other').pblWorkspaceInput(input)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      client.pblWorkspaceInput({ ...input, body: { ...body, data: '\u20ac'.repeat(6000) } }),
    ).rejects.toMatchObject({ status: 400 });
    const first = await client.pblWorkspaceInput(input);
    expect(first).toMatchObject({ duplicate: false, result: { accepted: true } });
    const repeat = await client.pblWorkspaceInput(input);
    expect(repeat).toMatchObject({ duplicate: true, seq: first.seq });
    expect(repeat.result).toBeUndefined();
    await expect(
      client.pblWorkspaceInput({ ...input, body: { ...body, data: 'other' } }),
    ).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(pty.input).toHaveBeenCalledOnce();
    const { rows } = await kernel.pool.query(
      'SELECT * FROM runtime_commands WHERE idempotency_key=$1',
      [input.idempotencyKey],
    );
    expect(JSON.stringify(rows)).not.toContain(body.data);
    const response = await client.streamPblTerminal({ id, environmentId, terminalId });
    expect(await framesUntil<{ type: string }>(response, (frame) => frame.type === 'exit')).toEqual(
      [{ type: 'ready' }, { type: 'output', base64: 'YQ==' }, { type: 'exit' }],
    );
    await expect(
      client.streamPblTerminal({ id, environmentId: randomUUID(), terminalId }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('closes a live terminal when access to its shared course ends', async () => {
    const { client, courseId, id, environmentId, terminalId } = await fixture(true, 'author');
    const list = vi.fn().mockResolvedValue([courseId]);
    resetPersistenceHooksForTests();
    configurePersistenceHooks({ name: 'test', library: { name: 'shared', list } });
    const cancel = vi.fn();
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        output = controller;
      },
      cancel,
    });
    const provider = vi
      .spyOn(SandboxService.prototype, 'terminalStream')
      .mockResolvedValueOnce(stream);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    onTestFinished(() => {
      clock.mockRestore();
      provider.mockRestore();
      resetPersistenceHooksForTests();
    });
    const frames = readFrames(await client.streamPblTerminal({ id, environmentId, terminalId }));
    onTestFinished(async () => {
      await frames.return();
    });
    const write = () =>
      output.enqueue(new TextEncoder().encode('data: {"type":"output","base64":"YQ=="}\n\n'));
    write();
    expect((await frames.next()).value).toMatchObject({ type: 'output' });
    list.mockClear();
    write();
    expect((await frames.next()).value).toMatchObject({ type: 'output' });
    expect(list).not.toHaveBeenCalled();
    list.mockResolvedValue([]);
    clock.mockReturnValue(Date.now() + 2000);
    write();
    expect((await frames.next()).done).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('leaves the key and progress untouched when a terminal or command is refused', async () => {
    pty.start.mockClear();
    const { client, id, environmentId, revision, epoch } = await fixture();
    const body = { environmentId, revision, epoch };
    const request = { id, body, idempotencyKey: randomUUID() };
    for (let i = 0; i < 2; i++)
      await expect(client.pblWorkspaceTerminal(request)).rejects.toMatchObject({ status: 409 });
    const run = (text: string) => client.pblWorkspaceRun({ ...request, body: { ...body, text } });
    await expect(run('\u20ac'.repeat(12_000))).rejects.toMatchObject({ status: 400 });
    expect(await client.getPblWorkspace({ id })).toMatchObject({ revision });
    expect(pty.start).not.toHaveBeenCalled();
    const accepted = await run('pwd');
    expect(accepted).toMatchObject({ duplicate: false, seq: revision + 1 });
    expect(await run('pwd')).toMatchObject({ duplicate: true, seq: accepted.seq });
    expect(pty.start).toHaveBeenCalledOnce();
  });

  it('refuses a changed file before claiming the key or invalidating progress', async () => {
    const { id, client, environmentId, revision, epoch } = await fixture(false);
    const body = {
      environmentId,
      revision,
      epoch,
      path: 'src/demo.py',
      expectedHash: digest('stale'),
    };
    const request = { id, idempotencyKey: randomUUID(), body };
    await expect(client.pblWorkspaceDelete(request)).rejects.toMatchObject({
      status: 409,
      reason: 'WORKSPACE_FILE_CONFLICT',
    });
    expect(pty.mutate).not.toHaveBeenCalled();
    const accepted = { ...request, body: { ...body, expectedHash: digest('original') } };
    const receipt = await client.pblWorkspaceDelete(accepted);
    expect(receipt).toMatchObject({ duplicate: false, result: { changed: true } });
    expect(await client.getPblWorkspace({ id })).toMatchObject({ revision: receipt.seq });
    expect(await client.pblWorkspaceDelete(accepted)).toMatchObject({ duplicate: true });
    expect(pty.mutate).toHaveBeenCalledOnce();
  });

  it('returns a preview grant once and never stores it in the command receipt', async () => {
    const { id, client, environmentId, revision, epoch, project } = await fixture(false);
    const original = project.application;
    const grant = { url: 'https://preview.example.test/#one-use', expiresAt: Date.now() + 60_000 };
    const preview = vi.spyOn(SandboxService.prototype, 'preview').mockResolvedValue(grant);
    try {
      project.application = {
        title: 'Demo',
        description: 'Example',
        argv: ['python', 'main.py'],
        port: 8000,
        healthPath: '/health',
        frontendPath: 'index.html',
      };
      const request = {
        id,
        idempotencyKey: randomUUID(),
        body: { environmentId, revision, epoch },
      };
      expect(await client.pblApplicationFrontend(request)).toMatchObject({
        result: { preview: grant },
      });
      const repeat = await client.pblApplicationFrontend(request);
      expect(repeat.duplicate).toBe(true);
      expect(repeat.result).toBeUndefined();
      expect(preview).toHaveBeenCalledOnce();
      const pageOrigin = 'http://localhost:3000';
      const opened = await kernel.fetch(owner, '/v1/pbl-studies/' + id + '/application/frontend', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          origin: pageOrigin,
        },
        body: JSON.stringify(request.body),
      });
      expect(opened.status).toBe(202);
      expect(preview).toHaveBeenLastCalledWith(environmentId, 8000, epoch, pageOrigin);
      const { rows } = await kernel.pool.query(
        'SELECT * FROM runtime_commands WHERE idempotency_key=$1',
        [request.idempotencyKey],
      );
      expect(JSON.stringify(rows)).not.toContain(grant.url);
      expect(
        (await kernel.pool.query('SELECT * FROM pbl_v3_commands WHERE study_id=$1', [id])).rows,
      ).toHaveLength(0);
    } finally {
      preview.mockRestore();
      project.application = original;
    }
  });

  it.each(['same run', 'replacement'])(
    'observes a retried launch without dispatching again (%s)',
    async (outcome) => {
      const { id, client, environmentId, revision, epoch, project } = await fixture(false);
      const original = project.application;
      const preview = vi.spyOn(SandboxService.prototype, 'preview').mockResolvedValue({
        url: 'https://preview.example.test/#fresh',
        expiresAt: Date.now() + 60_000,
      });
      const sourceHash = applicationFingerprint({ 'src/demo.py': 'original' });
      pty.probe
        .mockResolvedValueOnce(JSON.stringify({ sourceHash }))
        .mockResolvedValue(JSON.stringify({ sourceHash, httpStatus: 200 }));
      pty.start.mockClear();
      try {
        project.application = {
          title: 'Demo',
          description: 'Example',
          argv: ['python', 'main.py'],
          port: 8000,
          healthPath: '/health',
        };
        const request = {
          id,
          idempotencyKey: randomUUID(),
          body: { environmentId, revision, epoch },
        };
        const { result } = await client.pblApplicationOpen(request);
        expect(result).toMatchObject({ state: 'starting', runId: request.idempotencyKey });
        if (outcome === 'same run') {
          expect(await client.pblApplicationOpen(request)).toMatchObject({
            duplicate: true,
            result: {
              state: 'running',
              runId: request.idempotencyKey,
              preview: { url: 'https://preview.example.test/#fresh' },
            },
          });
          const attach = { ...request, idempotencyKey: randomUUID() };
          await client.pblApplicationOpen(attach);
          expect(await client.pblApplicationOpen(attach)).toMatchObject({
            duplicate: true,
            result: { runId: request.idempotencyKey },
          });
        } else {
          await kernel.pool.query(
            `INSERT INTO pbl_v3_commands(study_id,id,hash,result,stage_key)
             SELECT study_id,'application:'||$2,hash,
               result||jsonb_build_object('commandId',$2::text,'launchSequence',2),stage_key
               FROM pbl_v3_commands WHERE study_id=$1`,
            [id, randomUUID()],
          );
          await expect(client.pblApplicationOpen(request)).rejects.toMatchObject({
            status: 409,
            reason: 'PROGRESS_CHANGED',
          });
          expect(preview).not.toHaveBeenCalled();
        }
        expect(pty.start).toHaveBeenCalledOnce();
      } finally {
        preview.mockRestore();
        project.application = original;
      }
    },
  );
  it('stops the observed generation exactly once and refuses a stale stop with a fresh key', async () => {
    const { client, id, environmentId, revision, epoch } = await fixture();
    const stop = { id, idempotencyKey: randomUUID(), body: { environmentId, revision, epoch } };
    await whileBusy(environmentId, async () => {
      await expect(client.pblWorkspaceStop(stop)).rejects.toMatchObject({ status: 409 });
    });
    expect(await client.getPblWorkspace({ id })).toMatchObject({
      epoch,
      terminals: [{ state: 'running' }],
    });
    expect(await client.pblWorkspaceStop(stop)).toMatchObject({
      duplicate: false,
      result: { stopped: true },
    });
    expect(await client.pblWorkspaceStop(stop)).toMatchObject({ duplicate: true });
    await expect(
      client.pblWorkspaceStop({ ...stop, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ status: 409, reason: 'WORKSPACE_STOPPED' });
    expect(await client.getPblWorkspace({ id })).toMatchObject({
      epoch: epoch + 1,
      terminals: [{ state: 'closed' }],
    });
    expect(pty.close).toHaveBeenCalledOnce();
  });

  it('retries a failed stop only for the processes in the accepted generation', async () => {
    const { client, id, environmentId, terminalId, revision, epoch } = await fixture();
    const sandbox = await SandboxStore.open();
    const row = await sandbox.get(owner, environmentId);
    const original = randomUUID(),
      replacement = randomUUID();
    await sandbox.reserveCommand(row, original, 'original', epoch);
    const stop = { id, idempotencyKey: randomUUID(), body: { environmentId, revision, epoch } };
    pty.cancel.mockClear().mockRejectedValueOnce(new Error('Cancellation unavailable'));
    pty.close.mockClear();
    await expect(client.pblWorkspaceStop(stop)).rejects.toThrow();
    await sandbox.reserveCommand(row, replacement, 'replacement', epoch + 1);
    await expect(
      client.pblWorkspaceStop({ ...stop, body: { ...stop.body, epoch: epoch + 1 } }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    pty.close.mockRejectedValueOnce(new Error('Terminal unavailable'));
    await expect(client.pblWorkspaceStop(stop)).rejects.toThrow();
    expect(await client.pblWorkspaceStop(stop)).toMatchObject({ duplicate: true });
    expect(pty.cancel.mock.calls.map((call) => call[2])).toEqual([original, original]);
    expect(pty.close).toHaveBeenLastCalledWith(environmentId, environmentId, 42, terminalId);
    expect((await sandbox.get(owner, environmentId)).preview_epoch).toBe(epoch + 1);
    expect(await sandbox.listTerminals(row)).toEqual([{ id: terminalId, state: 'closed' }]);
    expect(await client.pblWorkspaceStop(stop)).toMatchObject({ duplicate: true });
    expect(pty.cancel).toHaveBeenCalledTimes(2);
    expect(pty.close).toHaveBeenCalledTimes(2);
  });

  async function whileBusy<T>(environmentId: string, run: () => Promise<T>) {
    const held = await kernel.pool.connect();
    const lock = ['sandbox.environment:' + environmentId];
    try {
      await held.query('SELECT pg_advisory_lock(hashtextextended($1,0))', lock);
      return await run();
    } finally {
      await held.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', lock);
      held.release();
    }
  }

  function sharedAccess(courseId: string) {
    const access = { worker: false };
    resetPersistenceHooksForTests();
    configurePersistenceHooks({
      name: 'test',
      library: {
        name: 'shared',
        list: async ({ principal }) =>
          principal.ownerId === owner && (access.worker || principal.assurance === 'verified')
            ? [courseId]
            : [],
      },
    });
    onTestFinished(resetPersistenceHooksForTests);
    return access;
  }

  it('accepts shared application controls only with access and the environment lock', async () => {
    const { client, courseId, id, environmentId, revision, epoch, project } = await fixture(
      false,
      'author',
    );
    const access = sharedAccess(courseId);
    const original = project.application;
    project.application = {
      title: 'Demo',
      description: 'Example',
      argv: ['python', 'main.py'],
      port: 8000,
      healthPath: '/health',
    };
    onTestFinished(() => {
      project.application = original;
    });
    const sourceHash = applicationFingerprint({ 'src/demo.py': 'original' });
    pty.probe.mockResolvedValue(JSON.stringify({ sourceHash, httpStatus: 200 }));
    pty.cancel.mockClear();
    pty.start.mockClear();
    const body = { environmentId, revision, epoch };
    const runId = randomUUID();
    const launch = { id, body, idempotencyKey: runId };
    const busy = { status: 409, reason: 'ENVIRONMENT_BUSY' };
    const denied = { status: 403, code: 'PBL_BACKGROUND_ACCESS_REQUIRED' };
    await expect(client.pblApplicationOpen(launch)).rejects.toMatchObject(denied);
    access.worker = true;
    const prepare = SandboxService.prototype.prepareApplicationCommand;
    // Another operation can acquire the lock after the initial file checks.
    const contention = vi
      .spyOn(SandboxService.prototype, 'prepareApplicationCommand')
      .mockImplementationOnce(async function (this: SandboxService, ...args) {
        return whileBusy(environmentId, () => prepare.apply(this, args));
      });
    try {
      await expect(client.pblApplicationOpen(launch)).rejects.toMatchObject(busy);
    } finally {
      contention.mockRestore();
    }
    expect(pty.start).not.toHaveBeenCalled();
    expect(await client.pblApplicationOpen(launch)).toMatchObject({
      duplicate: false,
      result: { state: 'running' },
    });
    expect(pty.start).toHaveBeenCalledOnce();
    const request = { id, body: { ...body, runId }, idempotencyKey: randomUUID() };
    access.worker = false;
    await expect(client.pblApplicationOpen(launch)).rejects.toMatchObject(denied);
    await expect(
      client.pblApplicationRenew({ ...request, body: { ...request.body, sourceSequence: '0' } }),
    ).rejects.toMatchObject(denied);
    await expect(
      client.pblApplicationRestart({ ...launch, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject(denied);
    await expect(
      client.pblApplicationStatus({ ...launch, idempotencyKey: randomUUID() }),
    ).resolves.toMatchObject({ result: { state: 'running' } });
    await whileBusy(environmentId, async () => {
      await expect(client.pblApplicationStop(request)).rejects.toMatchObject(busy);
    });
    expect(pty.cancel).not.toHaveBeenCalled();
    const retry = await client.pblApplicationStop(request);
    expect(retry).toMatchObject({ duplicate: false, result: { state: 'stopped' } });
    expect(pty.cancel).toHaveBeenCalledOnce();
    expect((await client.getPblWorkspace({ id })).applicationRuntime?.runState).toBe('cancelled');
    await expect(client.pblApplicationStop(request)).resolves.toMatchObject({ duplicate: true });
    expect(pty.cancel).toHaveBeenCalledOnce();

    // A failed stop must still address only the run named in its original request.
    access.worker = true;
    const second = randomUUID();
    await client.pblApplicationOpen({ ...launch, idempotencyKey: second });
    await client.pblApplicationStop(request);
    expect(pty.cancel).toHaveBeenCalledOnce();
    const stop = { id, body: { ...body, runId: second }, idempotencyKey: randomUUID() };
    pty.cancel.mockRejectedValueOnce(new Error('Cancellation unavailable'));
    await expect(client.pblApplicationStop(stop)).rejects.toThrow();
    await expect(client.pblApplicationStop(stop)).resolves.toMatchObject({ duplicate: true });
    expect(pty.cancel.mock.calls.map((call) => call[2])).toEqual([runId, second, second]);
    expect((await client.getPblWorkspace({ id })).applicationRuntime?.runState).toBe('cancelled');
  });

  it('checks the shared course before issuing and redeeming a frontend grant', async () => {
    const { client, courseId, id, environmentId, revision, epoch, project } = await fixture(
      false,
      'author',
    );
    const original = project.application;
    const files = project.files as Record<string, string>;
    const prev = files['index.html'];
    files['index.html'] = '<p>Sample</p>';
    project.application = {
      title: 'Demo',
      description: 'Example',
      argv: ['python', 'main.py'],
      port: 8000,
      healthPath: '/health',
      frontendPath: 'index.html',
    };
    const access = sharedAccess(courseId);
    onTestFinished(() => {
      project.application = original;
      if (prev === undefined) delete files['index.html'];
      else files['index.html'] = prev;
    });
    const request = { id, idempotencyKey: randomUUID(), body: { environmentId, revision, epoch } };
    await expect(client.pblApplicationFrontend(request)).rejects.toMatchObject({
      status: 403,
      code: 'PBL_BACKGROUND_ACCESS_REQUIRED',
    });
    access.worker = true;
    const response = await client.pblApplicationFrontend(request);
    expect(response.duplicate).toBe(false);
    const url = new URL(response.result!.preview!.url);
    const redeem = () => SandboxService.previewTarget(url.hash.slice(1), url.host, false, true);
    await expect(redeem()).resolves.toMatchObject({ transport: 'document', html: '<p>Sample</p>' });
    access.worker = false;
    await expect(redeem()).rejects.toMatchObject({ status: 404 });
  });
});

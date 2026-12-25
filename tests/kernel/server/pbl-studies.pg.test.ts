import { randomUUID } from 'node:crypto';
import { Value } from 'typebox/value';
import { beforeAll, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { GET as preview, POST as open } from '@/app/api/pbl/v3/route';
import { POST as activity } from '@/app/api/pbl/v3/activity/route';
import * as identity from '@/lib/server/identity/with-owner';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { principalFromStoredOwner } from '@/lib/server/identity/stored-owner';
import { applyStudyCommand, studyTransaction } from '@/lib/server/pbl-v3/commands';
import { LearningStore } from '@/lib/server/pbl-v3/store';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { packageBuiltin } from '@/lib/server/pbl-v3/project-package';
import { installProjectPackage } from '@/lib/server/pbl-v3/project-resolver';
import { digest } from '@/lib/server/pbl-v3/runtime';
import { SandboxService } from '@/lib/server/sandbox/service';
import { configurePersistenceHooks } from '@/lib/server/persistence-hooks';
import { resetPersistenceHooksForTests } from '@/lib/server/persistence-hooks/registry';
import { operations } from '@/runtime/contract';
import type { PblStudyFrame, RuntimeClient } from '@/runtime/contract/generated/sdk';
import { bootKernel, framesUntil, type Kernel } from './_kernel';

describe.skipIf(!process.env.PG_CONTRACT_URL)('Programming studies over the Runtime entry', () => {
  let kernel: Kernel;
  beforeAll(async () => {
    // Opening a sample checks installation availability. No sandbox or model is started.
    vi.spyOn(SandboxService, 'forOwner').mockResolvedValue({} as SandboxService);
    kernel = await bootKernel('openmaic_kernel_pbl_studies_test');
  });
  afterEach(() => {
    resetPersistenceHooksForTests();
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await kernel?.close();
  });

  async function sample(client: RuntimeClient) {
    const courseId = 'pbl-' + randomUUID();
    const input = { idempotencyKey: randomUUID(), body: { id: courseId } };
    const created = await client.createPblSample(input);
    expect(created).toMatchObject({ resource: { type: 'course', id: courseId }, duplicate: false });
    expect(await client.createPblSample(input)).toEqual({ ...created, duplicate: true });
    return { courseId, sceneId: courseId + '-scene' };
  }

  it('opens once, resumes the same study and follows its current snapshot even at the same revision', async () => {
    const client = kernel.as('sample-author');
    const body = await sample(client);
    const project = await client.getPblProject(body);
    expect(Value.Check(operations.getPblProject.response.schema, project)).toBe(true);
    expect(project).toMatchObject({ started: false, studyId: null });
    const input = { body, idempotencyKey: randomUUID() };
    const pair = await Promise.all([client.openPblStudy(input), client.openPblStudy(input)]);
    const opened = pair.find((receipt) => !receipt.duplicate)!;
    expect(pair).toContainEqual({ ...opened, duplicate: true });
    const { id } = opened.resource;
    expect(await client.getPblProject(body)).toMatchObject({ started: true, studyId: id });
    expect(await client.openPblStudy({ ...input, idempotencyKey: randomUUID() })).toMatchObject({
      resource: opened.resource,
    });
    const study = await client.getPblStudy({ id });
    expect(Value.Check(operations.getPblStudy.response.schema, study)).toBe(true);
    expect(study).toMatchObject({
      seq: opened.seq,
      view: {
        id,
        revision: opened.seq,
        environmentId: null,
        actions: expect.arrayContaining(['prepare']),
      },
    });
    const response = await client.streamPblStudyEvents({ id, afterSeq: study.seq });
    const [snapshot] = await framesUntil<PblStudyFrame>(response, () => true);
    expect(Value.Check(operations.streamPblStudyEvents.response.frame, snapshot)).toBe(true);
    expect(snapshot).toMatchObject({
      type: 'snapshot',
      seq: study.seq,
      view: { id, revision: study.seq, actions: study.view.actions },
    });
    await expect(
      client.getPblHistory({ id, sessionId: randomUUID(), through: 1 }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('recognizes an older per-study command without starting a new teaching turn', async () => {
    const client = kernel.as('existing-learner');
    const {
      resource: { id },
      seq,
    } = await client.openPblStudy({ body: await sample(client), idempotencyKey: randomUUID() });
    const key = randomUUID();
    // The original client hashed insertion order. A newer client sends the same
    // id as its request key, even after progress has moved past that revision.
    const original = { id: key, revision: seq, type: 'chat', uiLocale: 'en-US', text: 'Ready' };
    await kernel.pool.query(
      "INSERT INTO pbl_v3_commands(study_id,id,hash,result,stage_key) VALUES($1,$2,$3,$4,'earlier')",
      [id, key, digest(JSON.stringify(original)), { sessionId: 'private-session' }],
    );
    const request = {
      id,
      idempotencyKey: key,
      body: { text: original.text, revision: seq, uiLocale: original.uiLocale },
    };
    const accepted = await client.chatPblStudy(request);
    expect(accepted).not.toHaveProperty('result');
    expect(await client.chatPblStudy(request)).toEqual({ ...accepted, duplicate: true });
    const current = await client.getPblStudy({ id });
    expect(current.seq).toBe(seq);
    expect(current.view.busy).toBe(false);
  });

  it('acknowledges a test only after the frozen input commits, even when dispatch is interrupted', async () => {
    const principal = principalFromStoredOwner('tester');
    const client = kernel.as(principal.ownerId);
    const body = await sample(client);
    const {
      resource: { id },
      seq,
    } = await client.openPblStudy({ body, idempotencyKey: randomUUID() });
    const store = await LearningStore.open();
    const key = randomUUID();
    const command = {
      type: 'pbl_study',
      action: 'evaluate',
      target: id,
      key,
      request: { revision: seq },
    };
    const submit = (failBeforeCommit: boolean) => {
      const admission = { principal, command, courseId: body.courseId };
      return applyStudyCommand(store, admission, async () => {
        await studyTransaction(store, admission, async (db) => {
          await db.query(
            'UPDATE pbl_v3_studies SET revision=revision+1, evaluation=$2 WHERE id=$1',
            [id, { id: key, evaluationCommand: 'frozen' }],
          );
          if (failBeforeCommit) throw new Error('Before commit');
        });
        throw new Error('Interrupted dispatch');
      });
    };
    await expect(submit(true)).rejects.toThrow('Before commit');
    expect((await store.get(id, principal.ownerId)).evaluation).toBeNull();
    const { receipt } = await submit(false);
    expect(receipt).toEqual({ id, seq: seq + 1, duplicate: false });
    expect((await store.get(id, principal.ownerId)).evaluation).toMatchObject({ id: key });
    expect(
      await client.evaluatePblStudy({ id, idempotencyKey: key, body: command.request }),
    ).toMatchObject({ seq: receipt.seq, duplicate: true });
  });

  it('deduplicates accepted commands by owner, rejects key reuse and hides retired progress', async () => {
    const client = kernel.as('reset-learner');
    const body = await sample(client);
    const open = { body, idempotencyKey: randomUUID() };
    const {
      resource: { id },
      seq,
    } = await client.openPblStudy(open);
    const cancel = { id, body: { revision: seq }, idempotencyKey: randomUUID() };
    const accepted = await client.cancelPblStudy(cancel);
    expect(await client.cancelPblStudy(cancel)).toEqual({ ...accepted, duplicate: true });
    await expect(
      client.chatPblStudy({ ...cancel, body: { ...cancel.body, text: 'Hello' } }),
    ).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    const reset = { id, idempotencyKey: randomUUID() };
    vi.stubEnv('OPENMAIC_PBL_V3_PROGRESS_RESET', 'false');
    await expect(client.resetPblStudy(reset)).rejects.toMatchObject({ status: 404 });
    vi.stubEnv('OPENMAIC_PBL_V3_PROGRESS_RESET', 'true');
    const retired = await client.resetPblStudy(reset);
    expect(retired.seq).toBe(seq + 1);
    expect(await client.resetPblStudy(reset)).toEqual({ ...retired, duplicate: true });
    await expect(client.getPblStudy({ id })).rejects.toMatchObject({ status: 404 });
    await expect(client.openPblStudy(open)).rejects.toMatchObject({ status: 404 });
    await expect(client.cancelPblStudy(cancel)).rejects.toMatchObject({ status: 404 });
    await client.deleteCourse({ id: body.courseId, idempotencyKey: randomUUID() });
    await expect(client.resetPblStudy(reset)).rejects.toMatchObject({ status: 404 });
  });

  it('shares the same learner study across the web and Runtime while a course grant is valid', async () => {
    const author = kernel.as('web-author');
    const learner = kernel.as('web-learner');
    const body = await sample(author);
    const input = { body, idempotencyKey: randomUUID() };
    const own = await author.openPblStudy(input);
    const principal = {
      ...principalFromStoredOwner('web-learner'),
      assurance: 'verified' as const,
    };
    const owner = vi
      .spyOn(identity, 'withRequestOwner')
      .mockImplementation(async (_, handle) => handle(principal, new Headers()));
    const scene = { stageId: body.courseId, sceneId: body.sceneId };
    const url = 'http://localhost/api/pbl/v3';
    const headers = {
      'x-openmaic-sandbox': '1',
      'content-type': 'application/json',
      origin: 'http://localhost',
    };
    const webPreview = () =>
      preview(new Request(url + '?project=1&' + new URLSearchParams(scene), { headers }));
    const webOpen = () =>
      open(
        new Request(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'open', ...scene }),
        }),
      );
    const webActivity = () =>
      activity(
        new Request(url + '/activity', { method: 'POST', headers, body: JSON.stringify(scene) }),
      );
    let listed = true;
    resetPersistenceHooksForTests();
    configurePersistenceHooks({
      name: 'test-host',
      library: {
        name: 'shared',
        list: async ({ principal }) =>
          listed && principal.assurance === 'verified' ? [body.courseId] : [],
      },
    });
    try {
      expect(await (await webPreview()).json()).toMatchObject({ started: false, studyId: null });
      expect(await (await webActivity()).json()).toEqual({ recorded: false });
      const create = LearningStore.prototype.create;
      const revoke = vi.spyOn(LearningStore.prototype, 'create').mockImplementationOnce(function (
        this: LearningStore,
        ...args
      ) {
        listed = false;
        return create.apply(this, args);
      });
      try {
        expect((await webOpen()).status).toBe(404);
        expect(revoke).toHaveBeenCalledOnce();
      } finally {
        revoke.mockRestore();
      }
      listed = true;
      expect(await learner.getPblProject(body)).toMatchObject({ started: false });
      const view = await (await webOpen()).json();
      expect(view.id).toBeDefined();
      expect(view.id).not.toBe(own.resource.id);
      expect(await learner.openPblStudy(input)).toMatchObject({ resource: { id: view.id } });
      expect(await (await webPreview()).json()).toMatchObject({ started: true, studyId: view.id });
      expect(await (await webOpen()).json()).toMatchObject({ id: view.id });
      expect(await (await webActivity()).json()).toEqual({ recorded: true });
      listed = false;
      expect((await webPreview()).status).toBe(404);
      expect((await webOpen()).status).toBe(404);
      expect(await (await webActivity()).json()).toEqual({ recorded: false });
      await expect(learner.openPblStudy(input)).rejects.toMatchObject({ status: 404 });
      await expect(
        learner.openPblStudy({ ...input, body: { ...body, sceneId: 'other' } }),
      ).rejects.toMatchObject({ status: 404 });
      expect(await author.getPblProject(body)).toMatchObject({ studyId: own.resource.id });
    } finally {
      owner.mockRestore();
    }
  });

  it('separates progress on a shared course and rechecks its grant on reads, actions and retries', async () => {
    const author = kernel.as('author');
    const learner = kernel.as('reader');
    const body = await sample(author);
    // A packaged scene must retain the author's asset but never the author's progress.
    const documents = await getOwnerScopedDocumentStore('author');
    const project = installedProject({ id: 'greeting-python', version: '1.0.0' });
    const ref = await installProjectPackage('author', packageBuiltin(project));
    const document = await documents.loadDocument(body.courseId);
    if (!document) throw new Error('Expected sample course');
    document.scenes[0]!.content = { type: 'pbl', projectV3: ref };
    await documents.saveDocument(document);
    const input = { body, idempotencyKey: randomUUID() };
    await expect(learner.getPblProject(body)).rejects.toMatchObject({ status: 404 });
    await expect(learner.openPblStudy(input)).rejects.toMatchObject({ status: 404 });
    resetPersistenceHooksForTests();
    let listed = true;
    configurePersistenceHooks({
      name: 'test-host',
      library: {
        name: 'shared',
        list: async ({ principal }) =>
          listed && principal.assurance === 'verified' ? [body.courseId] : [],
      },
    });
    const {
      resource: { id },
    } = await learner.openPblStudy(input);
    expect(await learner.getPblProject(body)).toMatchObject({ started: true, studyId: id });
    const stream = await learner.streamPblStudyEvents({ id });
    const [snapshot] = await framesUntil<PblStudyFrame>(stream, () => true);
    expect(snapshot).toMatchObject({ type: 'snapshot', view: { id } });
    // A background read must not inherit the learner's request credentials.
    await expect((await LearningStore.open()).get(id, 'reader')).rejects.toMatchObject({
      status: 404,
    });
    const other = await author.openPblStudy(input);
    expect(other.resource.id).not.toBe(id);
    const { seq } = await learner.getPblStudy({ id });
    const cancel = { id, body: { revision: seq }, idempotencyKey: randomUUID() };
    await learner.cancelPblStudy(cancel);
    await expect(author.getPblStudy({ id })).rejects.toMatchObject({ status: 404 });
    await expect(author.cancelPblStudy(cancel)).rejects.toMatchObject({ status: 404 });
    listed = false;
    await expect(learner.getPblStudy({ id })).rejects.toMatchObject({
      status: 404,
      code: 'PBL_NOT_FOUND',
    });
    await expect(learner.streamPblStudyEvents({ id })).rejects.toMatchObject({ status: 404 });
    await expect(learner.cancelPblStudy(cancel)).rejects.toMatchObject({ status: 404 });
    await expect(learner.openPblStudy(input)).rejects.toMatchObject({ status: 404 });
    await expect(author.getPblStudy({ id: other.resource.id })).resolves.toMatchObject({
      view: { id: other.resource.id },
    });
  });
});

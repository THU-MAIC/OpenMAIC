import { randomUUID } from 'node:crypto';
import { studyClient } from '@/lib/pbl/study-client';
import { loseStudyResponse, studyCli } from '../../pbl/v3/study-clients';
import { Value } from 'typebox/value';
import { beforeAll, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import * as identity from '@/lib/server/identity/with-owner';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { principalFromStoredOwner } from '@/lib/server/identity/stored-owner';
import { applyStudyCommand, studyTransaction } from '@/lib/server/pbl-v3/commands';
import { LearningStore } from '@/lib/server/pbl-v3/store';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { compileSource } from '@/lib/server/pbl-v3/generation/source';
import { packageBuiltin } from '@/lib/server/pbl-v3/project-package';
import { installProjectPackage } from '@/lib/server/pbl-v3/project-resolver';
import { digest } from '@/lib/server/pbl-v3/runtime';
import {
  configureProjectModelProvider,
  resetProjectModelProviderForTests,
} from '@/lib/server/project-model';
import { SandboxError } from '@/lib/sandbox/errors';
import { SandboxService } from '@/lib/server/sandbox/service';
import { operations } from '@/runtime/contract';
import {
  createRuntimeClient,
  type PblStudyFrame,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';
import { refuseCourseReads } from '../../helpers/course-access';
import { authorSource } from '../../pbl/v3/author-fixture';
import { throughWebServer } from '../../helpers/web-server';
import { bootKernel, framesUntil, SERVICE_KEY, type Kernel } from './_kernel';

vi.mock('@/lib/server/courses/access', async (original) =>
  (await import('../../helpers/course-access')).revocableCourseAccess(original),
);

describe.skipIf(!process.env.PG_CONTRACT_URL)('Programming studies over the Runtime entry', () => {
  let kernel: Kernel;
  beforeAll(async () => {
    // Opening a sample checks installation availability. No sandbox or model is started.
    vi.spyOn(SandboxService, 'forOwner').mockResolvedValue({} as SandboxService);
    kernel = await bootKernel('openmaic_kernel_pbl_studies_test');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetProjectModelProviderForTests();
    refuseCourseReads();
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

  it('checks model access for the learner and the project they will actually open', async () => {
    const author = kernel.as('model-author');
    const returning = kernel.as('returning-reader');
    const body = await sample(author);
    const { resource } = await returning.openPblStudy({ body, idempotencyKey: randomUUID() });

    // A new reader sees the model project. The first reader keeps the ordinary sample.
    const documents = await getOwnerScopedDocumentStore('model-author');
    const document = await documents.loadDocument(body.courseId);
    if (!document) throw new Error('Expected sample course');
    const source = authorSource();
    const { bundle } = compileSource({ ...source, design: { ...source.design, model: true } });
    const ref = await installProjectPackage('model-author', bundle);
    document.scenes[0]!.content = { type: 'pbl', projectV3: ref };
    await documents.saveDocument(document);

    const issue = vi.fn();
    const verify = vi.fn();
    configureProjectModelProvider({
      baseUrl: () => 'https://models.example.org/v1',
      access: (ownerId) => (ownerId === 'model-author' ? 'available' : 'sign-in-required'),
      issue,
      verify,
    });
    const preview = await kernel.as('new-reader').getPblProject(body);
    expect(Value.Check(operations.getPblProject.response.schema, preview)).toBe(true);
    expect(preview).toMatchObject({ signInRequired: true, started: false, studyId: null });
    expect(await author.getPblProject(body)).not.toHaveProperty('signInRequired');
    const resume = await returning.getPblProject(body);
    expect(resume.studyId).toBe(resource.id);
    expect(resume).not.toHaveProperty('signInRequired');
    expect(issue).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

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

  it('retries a lost web acknowledgement from the CLI under the same local identity', async () => {
    vi.stubEnv('OWNER_SINGLE_USER', 'true');
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    const body = await sample(kernel.local);
    const key = randomUUID();
    await loseStudyResponse({ url: kernel.connection.url, serviceKey: SERVICE_KEY }, '', key, () =>
      studyClient.openPblStudy({ idempotencyKey: key, body }),
    );
    const receipt = await studyCli(
      kernel.handle.connectionFile,
      'open',
      body.courseId,
      body.sceneId,
      '--key',
      key,
    );
    expect(receipt).toMatchObject({
      duplicate: true,
      idempotencyKey: key,
      resource: { type: 'pbl_study' },
    });
    expect((await kernel.local.getPblProject(body)).studyId).toBe(receipt.resource.id);
    const rows = await kernel.pool.query(
      'SELECT id FROM pbl_v3_studies WHERE stage_id=$1 AND scene_id=$2',
      [body.courseId, body.sceneId],
    );
    expect(rows.rows).toEqual([{ id: receipt.resource.id }]);
  });

  it('advertises project studies alongside the enabled teaching agent', async () => {
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    expect((await kernel.local.getCapabilities()).features).toContain('pbl-studies');
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', '');
    expect((await kernel.local.getCapabilities()).features).not.toContain('pbl-studies');
  });

  it('keeps activity and onboarding private without starting or advancing a shared study', async () => {
    const author = kernel.as('activity-author');
    const learner = kernel.as('activity-learner');
    const body = await sample(author);
    const own = await author.openPblStudy({ body, idempotencyKey: randomUUID() });
    const before = { body, idempotencyKey: randomUUID() };
    expect(await learner.recordPblActivity(before)).toMatchObject({
      resource: { type: 'course', id: body.courseId },
      result: { recorded: false },
    });
    expect(await learner.getPblProject(body)).toMatchObject({ started: false });
    const {
      resource: { id },
      seq,
    } = await learner.openPblStudy({ body, idempotencyKey: randomUUID() });
    await kernel.pool.query(
      "UPDATE pbl_v3_studies SET last_used_at='2001-01-01Z' WHERE stage_id=$1",
      [body.courseId],
    );
    const store = await LearningStore.open();
    const read = () => store.get(id, 'activity-learner');
    // A retry should find its receipt even when new activity would be refused.
    vi.mocked(SandboxService.forOwner).mockRejectedValueOnce(
      new SandboxError('SANDBOX_DISABLED', 503, 'Sandbox disabled.'),
    );
    const otherScene = { ...before, body: { ...body, sceneId: 'another-scene' } };
    await expect(learner.recordPblActivity(otherScene)).rejects.toMatchObject({
      status: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(await learner.recordPblActivity(before)).toMatchObject({ duplicate: true });
    expect((await read()).last_used_at.getUTCFullYear()).toBe(2001);
    const current = { body, idempotencyKey: randomUUID() };
    await expect(learner.recordPblActivity(current)).rejects.toMatchObject({ status: 503 });
    expect(await learner.recordPblActivity(current)).toMatchObject({ result: { recorded: true } });
    const intro = { id, idempotencyKey: randomUUID() };
    await expect(author.completePblOnboarding(intro)).rejects.toMatchObject({ status: 404 });
    expect(await learner.completePblOnboarding(intro)).toMatchObject({
      resource: { type: 'pbl_study', id },
      seq,
      duplicate: false,
    });
    expect(await learner.completePblOnboarding(intro)).toMatchObject({ seq, duplicate: true });
    const changed = await read();
    expect(changed.last_used_at.getUTCFullYear()).toBeGreaterThan(2001);
    expect(changed.onboarding_completed_at).toBeTruthy();
    expect(changed.revision).toBe(seq);
    const original = await store.get(own.resource.id, 'activity-author');
    expect(original.last_used_at.getUTCFullYear()).toBe(2001);
    expect(original.onboarding_completed_at).toBeNull();

    refuseCourseReads((ownerId) => ownerId === 'activity-learner');
    await expect(learner.recordPblActivity(current)).rejects.toMatchObject({ status: 404 });
    await expect(learner.recordPblActivity(otherScene)).rejects.toMatchObject({ status: 404 });
    await expect(learner.completePblOnboarding(intro)).rejects.toMatchObject({ status: 404 });
    refuseCourseReads();
    await author.deleteCourse({ id: body.courseId, idempotencyKey: randomUUID() });
    await expect(
      learner.recordPblActivity({ body, idempotencyKey: randomUUID() }),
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
    vi.stubEnv('OPENMAIC_RUNTIME_URL', kernel.connection.url);
    vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', SERVICE_KEY);
    const page = createRuntimeClient({
      baseUrl: '/api',
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set('x-openmaic-sandbox', '1');
        headers.set('origin', 'http://localhost');
        return throughWebServer(
          new Request(new URL(String(url), 'http://localhost'), { ...init, headers }),
        );
      },
    });
    const webPreview = () => page.getPblProject(body);
    const webOpen = () => page.openPblStudy({ body, idempotencyKey: randomUUID() });
    const webActivity = () => page.recordPblActivity({ body, idempotencyKey: randomUUID() });
    const unavailable = { status: 404 };
    let readable = true;
    refuseCourseReads(
      (ownerId, assurance) => ownerId === 'web-learner' && !(readable && assurance === 'verified'),
    );
    try {
      expect(await webPreview()).toMatchObject({ started: false, studyId: null });
      expect(await webActivity()).toMatchObject({ result: { recorded: false } });
      const create = LearningStore.prototype.create;
      const revoke = vi.spyOn(LearningStore.prototype, 'create').mockImplementationOnce(function (
        this: LearningStore,
        ...args
      ) {
        readable = false;
        return create.apply(this, args);
      });
      try {
        await expect(webOpen()).rejects.toMatchObject(unavailable);
        expect(revoke).toHaveBeenCalledOnce();
      } finally {
        revoke.mockRestore();
      }
      readable = true;
      expect(await learner.getPblProject(body)).toMatchObject({ started: false });
      const { resource: view } = await webOpen();
      expect(view.id).not.toBe(own.resource.id);
      expect(await learner.openPblStudy(input)).toMatchObject({ resource: { id: view.id } });
      expect(await webPreview()).toMatchObject({ started: true, studyId: view.id });
      expect(await webOpen()).toMatchObject({ resource: { id: view.id } });
      expect(await webActivity()).toMatchObject({ result: { recorded: true } });
      readable = false;
      await expect(webPreview()).rejects.toMatchObject(unavailable);
      await expect(webOpen()).rejects.toMatchObject(unavailable);
      await expect(webActivity()).rejects.toMatchObject(unavailable);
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
    // Whoever knows the course's id may learn in it, and does not get it listed.
    expect(await learner.getPblProject(body)).toMatchObject({ started: false });
    expect((await learner.listCourses()).courses).toEqual([]);
    let readable = true;
    refuseCourseReads(
      (ownerId, assurance) => ownerId === 'reader' && !(readable && assurance === 'verified'),
    );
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
    readable = false;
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

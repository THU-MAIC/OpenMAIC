import { randomUUID } from 'node:crypto';
import { Value } from 'typebox/value';
import { beforeAll, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { resolvePBLContent, upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import { stripToDesignTemplate } from '@/lib/pbl/v2/runtime/learner-state';
import { omitUndefinedObjectMembers } from '@/lib/persistence/plain-json';
import { configurePersistenceHooks } from '@/lib/server/persistence-hooks';
import { resetPersistenceHooksForTests } from '@/lib/server/persistence-hooks/registry';
import * as teaching from '@/lib/server/guided-study/teaching';
import * as worker from '@/lib/server/guided-study/worker';
import { legacyPBLSceneFixture } from '@/tests/fixtures/pbl-v1-scene';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { courseDocument } from '@/tests/persistence/_stage-meta-tenancy-scenarios';
import { operations } from '@/runtime/contract';
import type { PblStudyFrame } from '@/runtime/contract/generated/sdk';
import { bootKernel, framesUntil, type Kernel } from './_kernel';

describe.skipIf(!process.env.PG_CONTRACT_URL)('guided studies over the Runtime SDK', () => {
  let kernel: Kernel;
  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_guided_study_test');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetPersistenceHooksForTests();
  });
  afterAll(async () => {
    await kernel?.close();
  });

  async function lesson(interrupted = false) {
    const courseId = randomUUID();
    const sceneId = randomUUID();
    const owner = 'owner-' + randomUUID();
    const scene = legacyPBLSceneFixture;
    if (scene.type !== 'pbl' || scene.content.type !== 'pbl') throw new Error();
    const source = resolvePBLContent(scene.content);
    if (source.kind !== 'legacy') throw new Error();
    const projectV2 = omitUndefinedObjectMembers(
      stripToDesignTemplate(upgradeLegacyPBLConfigToProjectV2(source.projectConfig)),
    );
    if (interrupted) projectV2.uiPhase = 'workspace';
    const documents = await getOwnerScopedDocumentStore(owner);
    await documents.saveDocument({
      ...courseDocument(courseId),
      scenes: [{ ...scene, stageId: courseId, id: sceneId, content: { type: 'pbl', projectV2 } }],
    });
    const client = kernel.as(owner);
    const input = { body: { courseId, sceneId }, idempotencyKey: randomUUID() };
    const card = await client.getPblProject(input.body);
    expect(Value.Check(operations.getPblProject.response.schema, card)).toBe(true);
    expect(card).toMatchObject({ studyId: null, started: false, journey: 'guidedProject' });
    expect((await client.getPblProject(input.body)).studyId).toBeNull();
    const {
      resource: { id },
    } = await client.openPblStudy(input);
    return { id, input, owner, client };
  }

  it('reopens one study and keeps progress and grades off the command boundary', async () => {
    const { id, input, client } = await lesson();
    expect(await client.openPblStudy(input)).toMatchObject({ resource: { id }, duplicate: true });
    expect(await client.openPblStudy({ ...input, idempotencyKey: randomUUID() })).toMatchObject({
      resource: { id },
    });
    expect((await client.getPblProject(input.body)).studyId).toBe(id);
    const study = await client.getPblStudy({ id });
    expect(Value.Check(operations.getPblStudy.response.schema, study)).toBe(true);
    expect(study.view.guided?.project.uiPhase).toBe('hero');
    const stream = await client.streamPblStudyEvents({ id, afterSeq: study.seq });
    const [snapshot] = await framesUntil<PblStudyFrame>(stream, () => true);
    expect(snapshot).toMatchObject({ type: 'snapshot', seq: study.seq });
    await expect(kernel.as('different').getPblStudy({ id })).rejects.toMatchObject({ status: 404 });
    const body = { revision: study.seq, project: { status: 'completed' }, score: 100 };
    await expect(
      client.launchPblStudy({ id, idempotencyKey: randomUUID(), body }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await client.getPblStudy({ id })).toEqual(study);
  });

  it('recovers accepted input without a client, fences a concurrent worker and retries the failed step only', async () => {
    const { id, client } = await lesson();
    const wake = vi.spyOn(worker, 'wakeTeaching').mockResolvedValue(undefined);
    const run = vi
      .spyOn(teaching, 'runTeachingStep')
      .mockRejectedValueOnce(new Error('model failed'))
      .mockImplementation(async (project) => ({ project }));
    const initial = await client.getPblStudy({ id });
    const launch = { id, body: { revision: initial.seq }, idempotencyKey: randomUUID() };
    const [one, two] = await Promise.all([
      client.launchPblStudy(launch),
      client.launchPblStudy(launch),
    ]);
    expect([one.duplicate, two.duplicate].sort()).toEqual([false, true]);
    expect(wake).toHaveBeenCalledTimes(1);
    wake.mockRestore();
    await Promise.all([worker.recoverTeaching(), worker.recoverTeaching()]);
    expect(run).toHaveBeenCalledTimes(1);
    const failed = await client.getPblStudy({ id });
    expect(failed.view.guided?.retryable).toBe(true);
    await expect(
      client.launchPblStudy({ ...launch, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });
    await client.resumePblStep({
      id,
      body: { revision: failed.seq },
      idempotencyKey: randomUUID(),
    });
    await vi.waitFor(async () => expect((await client.getPblStudy({ id })).view.busy).toBe(false));
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][1]).toEqual(run.mock.calls[0][1]);
    const ready = await client.getPblStudy({ id });
    const message = {
      id,
      idempotencyKey: randomUUID(),
      body: {
        revision: ready.seq,
        microtaskId: ready.view.guided!.currentTaskId!,
        text: 'one question',
      },
    };
    await expect(
      client.messagePblStudy({
        ...message,
        body: { ...message.body, text: 'bad\0text' },
      }),
    ).rejects.toMatchObject({ status: 400 });
    await client.messagePblStudy(message);
    expect(await client.messagePblStudy(message)).toMatchObject({ duplicate: true });
    await vi.waitFor(async () => expect((await client.getPblStudy({ id })).view.busy).toBe(false));
    expect(run).toHaveBeenCalledTimes(3);
    const current = await client.getPblStudy({ id });
    await client.restartPblProject({
      id,
      idempotencyKey: randomUUID(),
      body: { revision: current.seq },
    });
    await expect(
      client.messagePblStudy({ ...message, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await client.getPblStudy({ id })).view.guided?.project.uiPhase).toBe('hero');
  });

  it('lets the learner resume a missing opener explicitly and stops on unpersistable output', async () => {
    const run = vi.spyOn(teaching, 'runTeachingStep').mockImplementation(async (project) => ({
      project: { ...project, title: 'invalid\0output' },
    }));
    const { id, client } = await lesson(true);
    const initial = await client.getPblStudy({ id });
    expect(initial.view.actions).toEqual(['resume', 'reset']);
    expect(run).not.toHaveBeenCalled();
    await client.resumePblStep({
      id,
      body: { revision: initial.seq },
      idempotencyKey: randomUUID(),
    });
    await vi.waitFor(async () => expect((await client.getPblStudy({ id })).view.busy).toBe(false));
    await worker.recoverTeaching();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][1]).toMatchObject({ kind: 'instructor', phase: 'greeting' });
    expect((await client.getPblStudy({ id })).view.guided?.retryable).toBe(true);
  });

  it('checks durable classroom access before accepting work and access again on replay', async () => {
    const { input, id } = await lesson();
    let readable = true;
    resetPersistenceHooksForTests();
    configurePersistenceHooks({
      name: 'test-host',
      library: {
        name: 'shared',
        list: async ({ principal }) =>
          readable && principal.assurance === 'verified' ? [input.body.courseId] : [],
      },
    });
    const client = kernel.as('student');
    const shared = await client.openPblStudy(input);
    expect(shared.resource.id).not.toBe(id);
    await expect(
      client.launchPblStudy({
        id: shared.resource.id,
        body: { revision: shared.seq },
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 403 });
    readable = false;
    await expect(client.openPblStudy(input)).rejects.toMatchObject({ status: 404 });
    await expect(client.getPblStudy({ id: shared.resource.id })).rejects.toMatchObject({
      status: 404,
    });
  });
});

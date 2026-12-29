import { randomUUID } from 'node:crypto';
import { HttpAssetStore } from '@openmaic/storage';
import { handlePersistenceRequest } from '@/app/api/persistence/[...path]/route';
import { convertArrayToReadableStream, MockLanguageModelV3 } from 'ai/test';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { Value } from 'typebox/value';
import { beforeAll, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { run } from '@/cli/run';
import { resolvePBLContent, upgradeLegacyPBLConfigToProjectV2 } from '@/lib/pbl/legacy/read';
import { extractLearnerState, stripToDesignTemplate } from '@/lib/pbl/v2/runtime/learner-state';
import { pblSnapshotRecordPayload } from '@/lib/pbl/v2/runtime/record-payloads';
import { projectDesignForCopy } from '@/lib/pbl/v2/runtime/persisted-scene';
import { copyOf, planCourseEdit, recordAppliedEdit } from '@/lib/course-saving/course-edit-plan';
import { applyTimelineEntry, diffCourse } from '@/lib/edit/course-timeline';
import type { AppScene } from '@/lib/types/stage';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { omitUndefinedObjectMembers } from '@/lib/persistence/plain-json';
import {
  configureGenerationRunHooks,
  type GenerationRunHooks,
} from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import { configurePersistenceHooks } from '@/lib/server/persistence-hooks';
import { resetPersistenceHooksForTests } from '@/lib/server/persistence-hooks/registry';
import { callerScope, withServiceCaller } from '@/lib/server/service-calls/scope';
import * as modelResolver from '@/lib/server/resolve-model';
import * as teaching from '@/lib/server/guided-study/teaching';
import * as worker from '@/lib/server/guided-study/worker';
import { legacyPBLSceneFixture } from '@/tests/fixtures/pbl-v1-scene';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { courseDocument } from '@/tests/persistence/_stage-meta-tenancy-scenarios';
import { operations } from '@/runtime/contract';
import type { CommandReceipt, PblStudy, PblStudyFrame } from '@/runtime/contract/generated/sdk';
import { bootKernel, framesUntil, type Kernel } from './_kernel';

describe.skipIf(!process.env.PG_CONTRACT_URL)('guided studies over the Runtime SDK', () => {
  let kernel: Kernel;
  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_guided_study_test');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetGenerationRunHooksForTests();
    resetPersistenceHooksForTests();
  });
  afterAll(async () => {
    await kernel?.close();
  });

  function teachingHost() {
    resetGenerationRunHooksForTests();
    const ask = vi
      .fn<NonNullable<GenerationRunHooks['authorizePblTeaching']>>()
      .mockResolvedValue({ allow: true });
    configureGenerationRunHooks({ name: 'test-host', authorizePblTeaching: ask });
    return ask;
  }

  async function lesson({
    interrupted = false,
    quizzes = false,
    scenario = false,
    owner = 'owner-' + randomUUID(),
  } = {}) {
    const courseId = randomUUID();
    const sceneId = randomUUID();
    const scene = legacyPBLSceneFixture;
    if (scene.type !== 'pbl' || scene.content.type !== 'pbl') throw new Error();
    const source = resolvePBLContent(scene.content);
    if (source.kind !== 'legacy') throw new Error();
    const projectV2 = omitUndefinedObjectMembers(
      stripToDesignTemplate(upgradeLegacyPBLConfigToProjectV2(source.projectConfig)),
    );
    if (interrupted) projectV2.uiPhase = 'workspace';
    if (scenario) {
      // An older planner could supply the cast but omit scenarioStage.
      projectV2.scenario = {
        setting: 'In a garden',
        characters: [{ id: 'jo', name: 'Jo', persona: 'A gardener' }],
      };
      const prep = projectV2.milestones[0];
      Object.assign(projectV2.milestones[1].microtasks[0], {
        characterObjective: 'Private: hide the broken pump',
        successWhen: 'Private: ask about the pump',
        learnerBrief: 'Investigate the garden.',
      });
      projectV2.milestones.push({
        ...prep,
        id: 'wrapup',
        title: 'Debrief',
        order: 2,
        status: 'locked',
        documents: [],
        microtasks: [{ ...prep.microtasks[0], id: 'review' }],
      });
    }
    const documents = await getOwnerScopedDocumentStore(owner);
    const quiz = (order: number) => ({
      ...scene,
      id: `${sceneId}-quiz-${order}`,
      stageId: courseId,
      order,
      type: 'quiz' as const,
      title: 'Measurements',
      content: {
        type: 'quiz' as const,
        questions: [
          {
            id: 'one',
            type: 'single' as const,
            question: 'Which is a length?',
            options: [
              { value: 'A', label: 'Metre' },
              { value: 'B', label: 'Second' },
            ],
            answer: ['A'],
          },
        ],
      },
    });
    await documents.saveDocument({
      ...courseDocument(courseId),
      scenes: [
        ...(quizzes ? [quiz(0)] : []),
        { ...scene, stageId: courseId, id: sceneId, order: 1, content: { type: 'pbl', projectV2 } },
        ...(quizzes ? [quiz(2)] : []),
      ],
    });
    const client = kernel.as(owner);
    const input = { body: { courseId, sceneId }, idempotencyKey: randomUUID() };
    const card = await client.getPblProject(input.body);
    expect(Value.Check(operations.getPblProject.response.schema, card)).toBe(true);
    expect(card).toMatchObject({
      studyId: null,
      started: interrupted,
      journey: scenario ? 'rolePlay' : 'guidedProject',
    });
    if (scenario) expect(card.hero.scenario).toEqual({ characterName: 'Jo', roleplayCount: 1 });
    expect((await client.getPblProject(input.body)).studyId).toBeNull();
    const {
      resource: { id },
    } = await client.openPblStudy(input);
    return { id, input, owner, client };
  }

  it.each(['delete', 'replace', 'agent delete', 'agent rewrite', 'restart', 'conflict'])(
    'keeps the original study across a saved %s and undo, without seeding the copy',
    async (operation) => {
      const owner = 'owner-' + randomUUID();
      const courseId = randomUUID();
      const sceneId = randomUUID();
      const documents = await getOwnerScopedDocumentStore(owner);
      const client = kernel.as(owner);
      const legacy = legacyPBLSceneFixture;
      if (legacy.type !== 'pbl' || !legacy.content.projectConfig) throw new Error('fixture');
      const project = stripToDesignTemplate(
        upgradeLegacyPBLConfigToProjectV2(legacy.content.projectConfig),
      );
      const microtaskId = project.milestones[0].microtasks[0].id;
      project.uiPhase = 'workspace';
      project.submissions.push({
        id: 'work',
        microtaskId,
        kind: 'text',
        content: 'Original work',
        createdAt: project.createdAt,
      });
      project.threads[0].messages.push({
        id: 'turn',
        microtaskId,
        roleType: 'user',
        content: 'Original question',
        ts: project.createdAt,
      });
      const page: AppScene = omitUndefinedObjectMembers({
        ...legacy,
        stageId: courseId,
        id: sceneId,
        order: 1,
        content: { type: 'pbl' as const, projectV2: project },
      });
      const other: AppScene = {
        ...legacy,
        stageId: courseId,
        id: 'other',
        order: 0,
        type: 'quiz',
        content: { type: 'quiz', questions: [] },
      };
      const { stage } = courseDocument(courseId);
      await documents.saveDocument({ stage, scenes: [other, page] });
      const original = { stage, scenes: [other, page], currentSceneId: other.id };
      const preview = () => client.getPblProject({ courseId, sceneId });
      const copy = copyOf(original);
      async function save(scenes: AppScene[]) {
        const plan = planCourseEdit(
          copy,
          { stage, scenes },
          {
            structure: true,
            pages: new Set(scenes.map((s) => s.id)),
            stage: false,
            outline: false,
          },
        )!;
        await client.editCourse({ id: courseId, body: plan.body });
        recordAppliedEdit(copy, plan);
      }
      await save([other, { ...page, title: 'Renamed page' }]);
      expect(await preview()).toMatchObject({ started: true, studyId: null });
      if (operation === 'conflict') {
        const { runtimeStore } = await getServerPersistenceProvider(process.env.DATABASE_URL!);
        const sessionId = randomUUID();
        await runtimeStore.createSession({
          id: sessionId,
          kind: 'pbl',
          stageId: courseId,
          learnerKey: owner,
          status: 'active',
          createdAt: project.createdAt,
          updatedAt: project.createdAt,
        });
        const learnerState = extractLearnerState(project);
        learnerState.submissions[0].content = 'Other work';
        await runtimeStore.appendRecord({
          id: randomUUID(),
          sessionId,
          sceneId,
          createdAt: project.createdAt,
          payload: pblSnapshotRecordPayload({
            epoch: 0,
            learnerState,
            anchor: {},
            reason: 'write_cutover',
          }),
        });
        await expect(save([other])).rejects.toMatchObject({
          status: 409,
          code: 'PBL_HISTORY_CONFLICT',
        });
        expect(await documents.getScene(courseId, sceneId)).toHaveProperty(
          'content.projectV2.submissions.0.content',
          'Original work',
        );
        expect(await runtimeStore.listSessions(courseId, owner)).toHaveLength(1);
        return;
      }
      const open = async () =>
        (await client.openPblStudy({ body: { courseId, sceneId }, idempotencyKey: randomUUID() }))
          .resource.id;
      let prior: string | undefined;
      if (operation === 'restart') {
        prior = await open();
        await client.restartPblProject({
          id: prior,
          body: { revision: (await client.getPblStudy({ id: prior })).seq },
          idempotencyKey: randomUUID(),
        });
      }
      const changed = structuredClone(page);
      if (changed.type !== 'pbl') throw new Error('fixture');
      changed.content.projectV2!.title = 'New design';
      const after = {
        ...original,
        scenes:
          operation === 'replace' || operation === 'agent rewrite' ? [other, changed] : [other],
      };
      const entry = diffCourse(original, after, { origin: 'user', at: Date.now() })!;
      if (operation === 'agent delete') {
        await documents.changeDocument(courseId, (doc) => ({ ...doc, scenes: [other] }));
        copy.pages.delete(sceneId);
      } else if (operation === 'agent rewrite') {
        await documents.mutateScene(courseId, sceneId, () => projectDesignForCopy(changed));
        copy.pages.set(sceneId, changed);
      } else await save(after.scenes);
      const restored = applyTimelineEntry(after, entry, 'undo')!;
      await save(restored.scenes);
      const id = await open();
      const result = (await client.getPblStudy({ id })).view.guided!.project;
      if (prior) {
        expect(id).toBe(prior);
        expect(result.submissions).toEqual([]);
      } else {
        expect(result).toMatchObject({
          title: project.title,
          submissions: [{ content: 'Original work' }],
          threads: [{ messages: [{ content: 'Original question' }] }],
        });
      }
      const duplicate = { ...projectDesignForCopy(page), id: randomUUID(), order: 2 };
      await save([...restored.scenes, duplicate]);
      expect(await client.getPblProject({ courseId, sceneId: duplicate.id })).toMatchObject({
        started: false,
        studyId: null,
      });
      const revised = structuredClone(duplicate);
      if (revised.type !== 'pbl') throw new Error('fixture');
      revised.content.projectV2!.title = 'Revised design';
      await save([...restored.scenes, revised]);
      expect(await client.getPblProject({ courseId, sceneId: duplicate.id })).toMatchObject({
        hero: { title: 'Revised design' },
        started: false,
        studyId: null,
      });
      expect(
        await kernel.as('visitor-' + randomUUID()).getPblProject({ courseId, sceneId }),
      ).toMatchObject({ started: false, studyId: null });
    },
  );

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

  it('returns the receipt if the same command was accepted while the host was deciding', async () => {
    const ask = teachingHost();
    const { id, client } = await lesson();
    const run = vi
      .spyOn(teaching, 'runTeachingStep')
      .mockImplementation(async (project) => ({ project }));
    const { seq } = await client.getPblStudy({ id });
    const launch = { id, body: { revision: seq }, idempotencyKey: randomUUID() };
    let accepted: CommandReceipt | undefined;
    ask.mockImplementationOnce(async () => {
      // The first request must have released the key and study lock.
      accepted = await client.launchPblStudy(launch);
      return { allow: false, status: 429, code: 'TRY_LATER', message: 'Try later.' };
    });
    const slow = await client.launchPblStudy(launch);
    expect(accepted?.duplicate).toBe(false);
    expect(slow).toEqual({ ...accepted, duplicate: true });
    await vi.waitFor(async () => expect((await client.getPblStudy({ id })).view.busy).toBe(false));
    expect(ask).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('recovers accepted input without a client, fences a concurrent worker and retries the failed step only', async () => {
    const { id, client, owner, input } = await lesson();
    const wake = vi.spyOn(worker, 'wakeTeaching').mockResolvedValue(undefined);
    const callers = vi.fn();
    const run = vi.spyOn(teaching, 'runTeachingStep').mockImplementation(async (project) => {
      callers(callerScope()?.caller);
      if (callers.mock.calls.length === 1)
        throw Object.assign(new Error('private model detail'), { statusCode: 401 });
      return { project };
    });
    const initial = await client.getPblStudy({ id });
    const launch = { id, body: { revision: initial.seq }, idempotencyKey: randomUUID() };
    const [one, two] = await Promise.all([
      client.launchPblStudy(launch),
      client.launchPblStudy(launch),
    ]);
    expect([one.duplicate, two.duplicate].sort()).toEqual([false, true]);
    expect(wake).toHaveBeenCalledTimes(1);
    wake.mockRestore();
    const ask = teachingHost();
    await withServiceCaller({ ownerId: 'unrelated' }, () =>
      Promise.all([worker.recoverTeaching(), worker.recoverTeaching()]),
    );
    expect(run).toHaveBeenCalledTimes(1);
    const opening = {
      studyId: id,
      stepId: `instructor:greeting:${initial.view.guided!.currentTaskId}`,
    };
    const caller = { ownerId: owner, courseId: input.body.courseId };
    expect(callers).toHaveBeenNthCalledWith(1, {
      ...caller,
      pbl: { ...opening, attemptId: String(one.seq + 1) },
    });
    const failed = await client.getPblStudy({ id });
    expect(failed.view.guided).toMatchObject({
      retryable: true,
      failureCode: 'PROVIDER_AUTH_FAILED',
    });
    expect(JSON.stringify(failed)).not.toContain('private model detail');
    await expect(
      client.launchPblStudy({ ...launch, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });
    expect(ask).not.toHaveBeenCalled();
    const retry = await client.resumePblStep({
      id,
      body: { revision: failed.seq },
      idempotencyKey: randomUUID(),
    });
    await vi.waitFor(async () => expect((await client.getPblStudy({ id })).view.busy).toBe(false));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect(callers).toHaveBeenNthCalledWith(2, {
      ...caller,
      pbl: { ...opening, attemptId: String(retry.seq + 1) },
    });
    expect(run.mock.calls[1][1]).toEqual(run.mock.calls[0][1]);
    const ready = await client.getPblStudy({ id });
    expect(ready.view.guided?.failureCode).toBeUndefined();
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
    const sent = run.mock.calls[2][0].threads
      .flatMap((thread) => thread.messages)
      .find((item) => item.roleType === 'user')!;
    expect(callers.mock.calls[2][0].pbl.stepId).toBe(`instructor:instructing:${sent.id}`);
    await client.restartPblProject({
      id,
      idempotencyKey: randomUUID(),
      body: { revision: current.seq },
    });
    await expect(
      client.messagePblStudy({ ...message, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });
    const reset = await client.getPblStudy({ id });
    expect(reset.view.guided?.project.uiPhase).toBe('hero');
    expect(ask).toHaveBeenCalledTimes(2); // Only the explicit retry and the new message.
    await client.launchPblStudy({
      id,
      body: { revision: reset.seq },
      idempotencyKey: randomUUID(),
    });
    await vi.waitFor(async () => expect((await client.getPblStudy({ id })).view.busy).toBe(false));
    expect(callers.mock.calls[3][0].pbl).toMatchObject({
      studyId: id,
      stepId: `restart:1:${opening.stepId}`,
    });
  });

  function scriptedModel(delta = '{"feedback":"Good work.","score":82}') {
    const usage = {
      inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 0, text: 0, reasoning: 0 },
    };
    const finishReason = { unified: 'stop', raw: 'stop' } as const;
    return new MockLanguageModelV3({
      doGenerate: { content: [{ type: 'text', text: 'NONE' }], finishReason, usage, warnings: [] },
      doStream: {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: '1' },
          { type: 'text-delta', id: '1', delta },
          { type: 'text-end', id: '1' },
          { type: 'finish', finishReason, usage },
        ]),
      },
    });
  }

  async function studies(...args: string[]) {
    let stdout = '';
    let stderr = '';
    const code = await run(['studies', ...args], {
      env: { OPENMAIC_RUNTIME_CONNECTION_FILE: kernel.handle.connectionFile },
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
      signal: new AbortController().signal,
    });
    expect(code, stderr).toBe(0);
    return stdout;
  }

  it.each(['guided project', 'role-play'])('completes a %s entirely from the CLI', async (kind) => {
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    const scenario = kind === 'role-play';
    const { input, id: authorStudy } = await lesson({ scenario });
    const steps = new Set<string>();
    vi.spyOn(modelResolver, 'resolveModel');
    vi.mocked(modelResolver.resolveModel, { partial: true }).mockImplementation(
      async ({ stage }) => {
        steps.add(callerScope()!.caller.pbl!.stepId);
        return {
          model: scriptedModel(
            stage === 'pbl-v2-runtime:evaluate'
              ? '{"feedback":"Good plan.","score":82,"stars":4}'
              : 'Check the dry plots.',
          ),
        };
      },
    );

    const { courseId, sceneId } = input.body;
    const opened: CommandReceipt = JSON.parse(await studies('open', courseId, sceneId, '--json'));
    const { id } = opened.resource;
    expect(id).not.toBe(authorStudy);
    let revision = opened.seq;
    async function act(command: string, ...args: string[]) {
      const receipt = await studies(command, id, ...args, '--revision', String(revision), '--json');
      expect(JSON.parse(receipt)).toMatchObject({
        resource: { id },
        seq: revision + 1,
        duplicate: false,
      });
      const { view } = await vi.waitFor(
        async () => {
          const study: PblStudy = JSON.parse(await studies('show', id, '--json'));
          expect(study.view.busy).toBe(false);
          return study;
        },
        { timeout: 5000 },
      );
      revision = view.revision;
      return view;
    }

    let view = await act('launch');
    if (scenario) {
      view = await act('enter-scenario');
      view = await act('message', view.guided!.currentTaskId!, 'Where do you need water?');
      expect(view.actions).toContain('complete_act');
      view = await act('finish-act');
    } else {
      await act('submit', view.guided!.currentTaskId!, 'Measure soil moisture.');
      await act('confirm-task');
      view = await act('continue-milestone');
      await act('submit', view.guided!.currentTaskId!, 'Water the driest plot first.');
      view = await act('confirm-task');
    }
    expect(view.state.status).toBe('completed');
    expect(view.guided?.project.evaluations).toContainEqual(
      expect.objectContaining({ kind: 'final', feedback: 'Good plan.' }),
    );
    expect(await studies('show', id)).toContain('Good plan.');
    expect(steps.has('eval-final')).toBe(true);
    if (scenario) {
      expect([...steps]).toContainEqual(expect.stringMatching(/^simulator:instructing:/));
    } else {
      expect([...steps].filter((step) => step.startsWith('eval-task:'))).toHaveLength(2);
      expect([...steps]).toContainEqual(expect.stringMatching(/^eval-milestone:/));
    }
  });

  function interruptedEvaluator() {
    const model = scriptedModel();
    vi.spyOn(modelResolver, 'resolveModel');
    const resolve = vi.mocked(modelResolver.resolveModel, { partial: true });
    resolve.mockRejectedValueOnce(new Error('interrupted')).mockResolvedValue({
      model,
      modelInfo: { id: 'vision', name: 'Vision', capabilities: { vision: true } },
    });
    return model;
  }

  // Use the classroom's actual upload and download adapter, with the browser
  // requests dispatched locally to the persistence handler.
  function browserFiles(owner: string) {
    return new HttpAssetStore({
      baseUrl: 'http://localhost/api/persistence',
      headers: () => ({
        cookie: 'anonymous_id=' + owner.slice(5),
        'sec-fetch-site': 'same-origin',
      }),
      fetch: (url, init) =>
        handlePersistenceRequest(new Request(url, init), { poolFactory: () => kernel.pool }),
    });
  }

  const roots = async (id: string) =>
    (
      await kernel.pool.query(
        "SELECT asset_id FROM asset_root_refs WHERE root_kind='pbl-submission' AND root_id=$1",
        [id],
      )
    ).rows;

  async function launchForSubmission({ id, client }: Awaited<ReturnType<typeof lesson>>) {
    const settled = () =>
      vi.waitFor(
        async () => {
          const study = await client.getPblStudy({ id });
          expect(study.view.busy).toBe(false);
          return study;
        },
        { timeout: 5000 },
      );
    await client.launchPblStudy({
      id,
      idempotencyKey: randomUUID(),
      body: { revision: (await client.getPblStudy({ id })).seq },
    });
    const ready = await settled();
    return { ready, settled };
  }

  it('retains a library original only on admission and replays the receipt after removal', async () => {
    const ask = teachingHost();
    const study = await lesson({ owner: 'anon:' + randomUUID() });
    const { id, client } = study;
    const bytes = await (await PDFDocument.create()).save();
    const upload = async (owner: typeof client) => {
      const { resource } = await owner.registerMaterial({
        idempotencyKey: randomUUID(),
        body: { name: 'Garden.pdf', bytes: bytes.length },
      });
      await owner.putMaterialPart({ id: resource.id, number: '1', body: new Uint8Array(bytes) });
      await owner.completeMaterial({ id: resource.id, idempotencyKey: randomUUID() });
      return resource.id;
    };
    const materialId = await upload(client);
    const foreign = await upload(kernel.as('other-' + randomUUID()));
    const run = vi
      .spyOn(teaching, 'runTeachingStep')
      .mockImplementation(async (project) => ({ project }));
    const { ready, settled } = await launchForSubmission(study);
    const body = {
      revision: ready.seq,
      microtaskId: ready.view.guided!.currentTaskId!,
      kind: 'file' as const,
      content: 'Measure the dry beds first.',
      materialId,
    };
    const command = { id, idempotencyKey: randomUUID(), body };
    for (const change of [{ materialId: foreign }, { fileAssetId: 'another' }]) {
      await expect(
        client.submitPblStudy({ ...command, body: { ...body, ...change } }),
      ).rejects.toMatchObject({ status: 400, code: 'INVALID_REQUEST' });
    }
    expect(ask).toHaveBeenCalledTimes(1); // Only the opening.
    ask.mockResolvedValueOnce({
      allow: false,
      status: 429,
      code: 'TRY_LATER',
      message: 'Try later.',
      headers: { 'retry-after': '30' },
    });
    const refused = await kernel.fetch(study.owner, `/v1/pbl-studies/${id}/submit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': command.idempotencyKey,
        'x-client-channel': 'desktop',
        cookie: 'private=value',
      },
      body: JSON.stringify(body),
    });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('30');
    expect(await refused.json()).toEqual({ error: { code: 'TRY_LATER', message: 'Try later.' } });
    const [context] = ask.mock.calls[1];
    expect(context).toEqual({
      principal: expect.objectContaining({ ownerId: study.owner }),
      courseId: study.input.body.courseId,
      studyId: id,
      headers: expect.any(Headers),
    });
    expect(context.headers.get('x-client-channel')).toBe('desktop');
    for (const name of ['cookie', 'authorization', 'x-openmaic-principal']) {
      expect(context.headers.has(name)).toBe(false);
    }
    expect(await client.getPblStudy({ id })).toEqual(ready);
    expect(await roots(id)).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);
    await client.submitPblStudy(command);
    const saved = await settled();
    await client.deleteMaterial({ id: materialId, idempotencyKey: randomUUID() });
    expect(await client.submitPblStudy(command)).toMatchObject({ duplicate: true });
    await client.launchPblStudy({
      id,
      body: { revision: saved.seq },
      idempotencyKey: randomUUID(),
    });
    expect(ask).toHaveBeenCalledTimes(3); // Opening, refused submission, accepted retry.
    expect(run).toHaveBeenCalledTimes(2);
    const [root] = await roots(id);
    expect(saved.view.guided?.project.submissions).toMatchObject([
      { filename: 'Garden.pdf', mimeType: 'application/pdf', fileAssetId: root.asset_id },
    ]);
    const { assetStore } = await getServerPersistenceProvider(process.env.DATABASE_URL!);
    const original = await assetStore.resolve(assetPrincipalForOwner(study.owner), root.asset_id);
    expect(Buffer.from(original!.bytes)).toEqual(Buffer.from(bytes));
  });

  it.each(['image/png', 'application/pdf'])(
    'pins only the accepted private %s original through evaluation retry and releases it on restart',
    async (mimeType) => {
      const study = await lesson({ owner: 'anon:' + randomUUID() });
      const { id, client, owner } = study;
      const browser = browserFiles(owner);
      const { assetStore } = await getServerPersistenceProvider(process.env.DATABASE_URL!);
      const principal = assetPrincipalForOwner(owner);
      const image = mimeType === 'image/png';
      const content = image ? '' : 'My garden notes';
      const pdf = await PDFDocument.create();
      pdf.addPage().drawText(content);
      const original = image
        ? await sharp({ create: { width: 1024, height: 1024, channels: 3, background: 'red' } })
            .png({ compressionLevel: 0 })
            .toBuffer()
        : Buffer.from(await pdf.save());
      if (image) expect(original.length).toBeGreaterThan(2 * 1024 * 1024);
      const blob = new Blob([new Uint8Array(original)], { type: mimeType });
      const fileAssetId = await browser.put(blob, { contentType: mimeType });
      const foreign = await assetStore.put(assetPrincipalForOwner(randomUUID()), blob);

      // Only bypass the greeting. Run the real evaluator through failure and retry.
      vi.spyOn(teaching, 'runTeachingStep').mockImplementationOnce(async (project) => ({
        project,
      }));
      const { ready, settled } = await launchForSubmission(study);
      const body = {
        revision: ready.seq,
        microtaskId: ready.view.guided!.currentTaskId!,
        kind: 'file' as const,
        filename: image ? 'garden.png' : 'garden.pdf',
        mimeType,
        content,
        fileAssetId,
      };
      const command = { id, idempotencyKey: randomUUID(), body };
      const replace = (change: Partial<typeof body>) =>
        client.submitPblStudy({ ...command, body: { ...body, ...change } });
      const invalid = { status: 400, code: 'INVALID_REQUEST' };
      await expect(replace({ fileAssetId: foreign })).rejects.toMatchObject(invalid);
      await expect(replace({ mimeType: 'image/jpeg' })).rejects.toMatchObject(invalid);
      const fake = await assetStore.put(
        principal,
        new Blob(['not an attachment'], { type: mimeType }),
      );
      await expect(replace({ fileAssetId: fake })).rejects.toMatchObject(invalid);
      if (image) {
        const oversized = new Blob([blob, new Uint8Array(5 * 1024 * 1024 + 1 - blob.size)], {
          type: mimeType,
        });
        const tooLarge = await assetStore.put(principal, oversized);
        await expect(replace({ fileAssetId: tooLarge })).rejects.toMatchObject(invalid);
      }
      expect(await roots(id)).toEqual([]);

      const model = interruptedEvaluator();
      await client.submitPblStudy(command);
      const failed = await settled();
      expect(failed.view.guided?.retryable).toBe(true);
      expect(await roots(id)).toEqual([{ asset_id: fileAssetId }]);
      expect(await client.submitPblStudy(command)).toMatchObject({ duplicate: true });
      const replacement = await assetStore.put(principal, blob);
      await expect(replace({ fileAssetId: replacement })).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED',
      });

      await client.resumePblStep({
        id,
        idempotencyKey: randomUUID(),
        body: { revision: failed.seq },
      });
      const reviewed = await settled();
      expect(reviewed.view.guided?.project).toMatchObject({
        submissions: [{ fileAssetId, mimeType, content }],
        evaluations: [{ score: 82 }],
      });
      expect(JSON.stringify(reviewed)).not.toContain('data:image/');
      expect(
        vi.mocked(modelResolver.resolveModel).mock.calls.map(([request]) => request.workspaceId),
      ).toEqual([owner, owner]);
      expect(model.doStreamCalls).toHaveLength(1);
      const parts = model.doStreamCalls[0].prompt.flatMap((message) =>
        message.role === 'user' ? message.content : [],
      );
      expect(
        parts.some((part) =>
          image
            ? part.type === 'file' && part.mediaType.startsWith('image/')
            : part.type === 'text' && part.text.includes(content),
        ),
      ).toBe(true);
      const other = browserFiles('anon:' + randomUUID());
      expect(await other.resolve(fileAssetId)).toBeNull();
      await other.close();
      const url = await browser.resolve(fileAssetId);
      expect(url).toBeTruthy();
      const downloaded = await (await fetch(url!)).arrayBuffer();
      expect(Buffer.from(downloaded).equals(original)).toBe(true);
      await browser.close();

      await client.restartPblProject({
        id,
        idempotencyKey: randomUUID(),
        body: { revision: reviewed.seq },
      });
      await expect(
        client.submitPblStudy({ ...command, idempotencyKey: randomUUID() }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await roots(id)).toEqual([]);
    },
  );

  it.each(['text', 'image'])('finishes one accepted %s review across sign-in', async (kind) => {
    const owner = 'anon:' + randomUUID();
    const account = 'user:' + randomUUID();
    const provider = await getServerPersistenceProvider(process.env.DATABASE_URL!);
    const study = await lesson({ owner });
    const { id, client } = study;
    vi.spyOn(teaching, 'runTeachingStep').mockImplementationOnce(async (project) => ({ project }));
    const { ready } = await launchForSubmission(study);
    const model = scriptedModel();
    vi.spyOn(modelResolver, 'resolveModel');
    const resolve = vi.mocked(modelResolver.resolveModel, { partial: true });
    resolve.mockImplementation(async () => {
      // The worker has already claimed the attempt, before it reads the file or saves its score.
      await claimOwner(owner, account, { provider });
      return { model, modelInfo: { id: 'vision', name: 'Vision', capabilities: { vision: true } } };
    });
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } })
      .png()
      .toBuffer();
    const submission =
      kind === 'text'
        ? { kind: 'text' as const, content: 'Garden notes' }
        : {
            kind: 'file' as const,
            content: '',
            mimeType: 'image/png',
            filename: 'garden.png',
            fileAssetId: await provider.assetStore.put(
              assetPrincipalForOwner(owner),
              new Blob([new Uint8Array(png)], { type: 'image/png' }),
            ),
          };
    const wake = vi.spyOn(worker, 'wakeTeaching');
    await client.submitPblStudy({
      id,
      idempotencyKey: randomUUID(),
      body: { revision: ready.seq, microtaskId: ready.view.guided!.currentTaskId!, ...submission },
    });
    await wake.mock.results[0].value;
    const result = await kernel.as(account).getPblStudy({ id });
    expect(result.view.busy).toBe(false);
    expect(result.view.actions).toContain('complete_pending_task');
    expect(result.view.guided?.project).toMatchObject({
      submissions: [submission],
      evaluations: [{ score: 82 }],
    });
    expect(model.doStreamCalls).toHaveLength(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    await expect(client.getPblStudy({ id })).rejects.toMatchObject({ status: 404 });
  });

  it('runs a delayed wake for the claimed account and discards output after access is revoked', async () => {
    const { input } = await lesson();
    const owner = 'anon:' + randomUUID();
    const account = 'user:' + randomUUID();
    const provider = await getServerPersistenceProvider(process.env.DATABASE_URL!);
    const client = kernel.as(owner);
    const shared = await client.openPblStudy(input);
    const { id } = shared.resource;
    vi.spyOn(worker, 'wakeTeaching').mockResolvedValue(undefined);
    await client.launchPblStudy({
      id,
      idempotencyKey: randomUUID(),
      body: { revision: shared.seq },
    });
    await claimOwner(owner, account, { provider });
    let readable = true;
    resetPersistenceHooksForTests();
    configurePersistenceHooks({
      name: 'test-host',
      courses: { authorizeRead: async () => ({ allow: readable }) },
    });
    const callers = vi.fn();
    vi.spyOn(teaching, 'runTeachingStep').mockImplementationOnce(
      async (project, _step, options) => {
        callers(callerScope()?.caller, options?.workspaceId);
        readable = false;
        return { project: { ...project, uiPhase: 'hero' } };
      },
    );
    await worker.continueTeaching(owner, id);
    expect(callers).toHaveBeenCalledWith(
      {
        ownerId: account,
        courseId: input.body.courseId,
        pbl: expect.objectContaining({ studyId: id }),
      },
      account,
    );
    readable = true;
    const after = await kernel.as(account).getPblStudy({ id });
    expect(after.view.guided).toMatchObject({ retryable: true, project: { uiPhase: 'workspace' } });
  });

  it('moves a private original on sign-in and releases only the deleted course’s reference', async () => {
    const owner = 'anon:' + randomUUID();
    const account = 'user:' + randomUUID();
    const provider = await getServerPersistenceProvider(process.env.DATABASE_URL!);
    const { assetStore } = provider;
    const original = Buffer.from(await (await PDFDocument.create()).save());
    const mimeType = 'application/pdf';
    const fileAssetId = await assetStore.put(
      assetPrincipalForOwner(owner),
      new Blob([new Uint8Array(original)], { type: mimeType }),
    );
    vi.spyOn(teaching, 'runTeachingStep').mockImplementation(async (project) => ({ project }));
    async function submit() {
      const study = await lesson({ owner });
      const { ready, settled } = await launchForSubmission(study);
      await study.client.submitPblStudy({
        id: study.id,
        idempotencyKey: randomUUID(),
        body: {
          revision: ready.seq,
          microtaskId: ready.view.guided!.currentTaskId!,
          kind: 'file',
          filename: 'notes.pdf',
          mimeType,
          fileAssetId,
          content: 'Garden notes',
        },
      });
      await settled();
      return study;
    }
    const first = await submit();
    const other = await submit();
    await claimOwner(owner, account, { provider });
    const client = kernel.as(account);
    expect(
      (await client.getPblStudy({ id: first.id })).view.guided?.project.submissions,
    ).toMatchObject([{ fileAssetId }]);
    expect(await assetStore.resolve(assetPrincipalForOwner(owner), fileAssetId)).toBeNull();
    await kernel.pool.query('UPDATE stage_meta SET deleted_at=now() WHERE stage_id=$1', [
      first.input.body.courseId,
    ]);
    expect(await roots(first.id)).toEqual([{ asset_id: fileAssetId }]);
    await worker.recoverTeaching();
    expect(await roots(first.id)).toEqual([]);
    expect(await roots(other.id)).toEqual([{ asset_id: fileAssetId }]);
    const stored = await assetStore.resolve(assetPrincipalForOwner(account), fileAssetId);
    expect(Buffer.from(stored!.bytes).equals(original)).toBe(true);
  });

  it('lets the learner resume a missing opener explicitly and stops on unpersistable output', async () => {
    const run = vi.spyOn(teaching, 'runTeachingStep').mockImplementation(async (project) => ({
      project: { ...project, title: 'invalid\0output' },
    }));
    const { id, client } = await lesson({ interrupted: true });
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

  it('keeps a repaired scenario through the checkpoint used by the simulator', async () => {
    const ask = teachingHost();
    const { id, client } = await lesson({ scenario: true });
    const initial = await client.getPblStudy({ id });
    const stream = await client.streamPblStudyEvents({ id });
    const [snapshot] = await framesUntil<PblStudyFrame>(stream, () => true);
    expect(snapshot).toMatchObject({ type: 'snapshot', ...initial });
    expect(JSON.stringify(initial)).not.toContain('Private:');
    expect(JSON.stringify(initial)).toContain('Investigate the garden.');
    const observed: PblStudyFrame[] = [];
    const run = vi
      .spyOn(teaching, 'runTeachingStep')
      .mockImplementation(async (project, step, options) => {
        if (step.kind === 'simulator') {
          const emit = options!.onEvent!;
          if (step.phase === 'greeting') {
            emit({ type: 'sim_phase', phase: 'narration' });
            emit({
              type: 'project_patch',
              patch: {
                kind: 'message',
                message: {
                  id: 'opening',
                  roleType: 'system',
                  content: 'A sunny day.',
                  ts: project.updatedAt,
                },
              },
            });
            emit({ type: 'sim_phase', phase: 'character' });
          } else {
            emit({ type: 'sim_phase', phase: 'character' });
            emit({ type: 'token', delta: 'We need water.' });
            emit({ type: 'sim_phase', phase: 'narration' });
          }
          const stream = await client.streamPblStudyEvents({ id });
          const frames = await framesUntil<PblStudyFrame>(
            stream,
            (frame) => frame.type === 'observed',
          );
          observed.push(frames.at(-1)!);
        }
        return { project };
      });
    const command = async () => ({
      id,
      body: { revision: (await client.getPblStudy({ id })).seq },
      idempotencyKey: randomUUID(),
    });
    await client.launchPblStudy(await command());
    await vi.waitFor(async () =>
      expect((await client.getPblStudy({ id })).view.actions).toContain('enter_scenario'),
    );
    await client.enterPblScenario(await command());
    await vi.waitFor(async () => expect((await client.getPblStudy({ id })).view.busy).toBe(false));
    const [restored, step] = run.mock.calls[1];
    expect(step).toMatchObject({ kind: 'simulator', phase: 'greeting' });
    expect(restored.milestones.map((m) => m.scenarioStage)).toEqual(['prep', 'roleplay', 'wrapup']);
    expect(restored.milestones[1].microtasks[0].characterObjective).toBe(
      'Private: hide the broken pump',
    );
    const active = await client.getPblStudy({ id });
    expect(JSON.stringify(active)).not.toContain('Private:');
    expect(active.view.role).toBe('simulator');
    await client.messagePblStudy({
      id,
      idempotencyKey: randomUUID(),
      body: {
        revision: active.seq,
        microtaskId: active.view.guided!.currentTaskId!,
        text: 'How can I help?',
      },
    });
    await vi.waitFor(async () => expect((await client.getPblStudy({ id })).view.busy).toBe(false));
    expect(ask).toHaveBeenCalledTimes(3); // Launch, enter the scenario and speak to the character.
    expect(observed).toMatchObject([
      {
        draft: {
          speaker: 'character',
          text: '',
          previous: { speaker: 'narration', text: 'A sunny day.' },
        },
      },
      {
        draft: {
          speaker: 'narration',
          text: '',
          previous: { speaker: 'character', text: 'We need water.' },
        },
      },
    ]);
  });

  it('teaches an unlisted visitor from their own preceding quizzes and stops after deletion', async () => {
    const { input, id, client: author } = await lesson({ quizzes: true });
    const { courseId, sceneId } = input.body;
    const ownerId = 'anon:' + randomUUID();
    const client = kernel.as(ownerId);
    expect((await client.listCourses()).courses).toEqual([]);
    const submit = (order: number, one: string) => ({
      id: courseId,
      sceneId: `${sceneId}-quiz-${order}`,
      body: { attemptId: randomUUID(), previous: null, answers: { one } },
    });
    await author.putQuizSubmission(submit(0, 'B'));
    await client.putQuizSubmission(submit(0, 'A'));
    await client.putQuizSubmission(submit(2, 'B'));
    const shared = await client.openPblStudy(input);
    expect(shared.resource.id).not.toBe(id);
    const launch = {
      id: shared.resource.id,
      body: { revision: shared.seq },
      idempotencyKey: randomUUID(),
    };
    const forged = { ...launch.body, priorQuizResults: [] };
    await expect(client.launchPblStudy({ ...launch, body: forged })).rejects.toMatchObject({
      status: 400,
    });
    const callers = vi.fn();
    const run = vi.spyOn(teaching, 'runTeachingStep').mockImplementation(async (project) => {
      callers(callerScope()?.caller);
      return { project };
    });
    await client.launchPblStudy(launch);
    await vi.waitFor(async () =>
      expect((await client.getPblStudy({ id: launch.id })).view.busy).toBe(false),
    );
    expect(callers).toHaveBeenCalledWith({
      ownerId,
      courseId,
      pbl: expect.objectContaining({ studyId: launch.id }),
    });
    expect(run.mock.calls[0][0].proficiencyAssessment?.signals).toMatchObject([
      { kind: 'quiz_accuracy', direction: 1 },
    ]);
    expect((await author.getPblStudy({ id })).view.guided?.project.uiPhase).toBe('hero');
    await author.deleteCourse({ id: courseId, idempotencyKey: randomUUID() });
    await expect(client.getPblStudy({ id: launch.id })).rejects.toMatchObject({ status: 404 });
    await expect(client.openPblStudy(input)).rejects.toMatchObject({ status: 404 });
    await expect(client.launchPblStudy(launch)).rejects.toMatchObject({ status: 404 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('checks durable classroom access before accepting work and access again on replay', async () => {
    const { input, id } = await lesson();
    let readable = true;
    resetPersistenceHooksForTests();
    configurePersistenceHooks({
      name: 'test-host',
      courses: {
        authorizeRead: async ({ principal }) => ({
          allow: readable && principal.assurance === 'verified',
        }),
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

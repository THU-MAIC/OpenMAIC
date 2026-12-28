import { convertArrayToReadableStream, MockLanguageModelV3 } from 'ai/test';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { isPBLProjectV2, type PBLMilestone, type PBLProjectV2 } from '@/lib/pbl/v2/types';
import { PBL_SIMULATOR_AGENT_ID } from '@/lib/pbl/v2/operations/kernel/progress';
import { computeCompletionStats } from '@/lib/pbl/v2/operations/runtime/completion-stats';
import { taskEvaluationStatusForMicrotask } from '@/lib/pbl/v2/agents/instructor';
import { guidedSnapshot } from '@/lib/server/guided-study/service';
import {
  allowedGuidedActions,
  needsInitialOpener,
  GuidedActionError,
  prepareTeaching,
  runTeachingStep,
  type TeachingResult,
} from '@/lib/server/guided-study/teaching';

const resolve = vi.hoisted(() => vi.fn());
vi.mock('@/lib/server/resolve-model', () => ({ resolveModel: resolve }));

// Keep the real agent, its prompts, parser and patches. Only the provider is scripted.
function script(...lines: string[]) {
  const usage = {
    inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 0, text: 0, reasoning: 0 },
  };
  const finishReason = { unified: 'stop', raw: 'stop' } as const;
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: '1' },
        { type: 'text-delta', id: '1', delta: lines.shift() ?? '' },
        { type: 'text-end', id: '1' },
        { type: 'finish', finishReason, usage },
      ]),
    }),
    doGenerate: async () => ({
      content: [{ type: 'text', text: 'NONE' }],
      finishReason,
      usage,
      warnings: [],
    }),
  });
  resolve.mockResolvedValue({ model, modelInfo: { capabilities: { vision: true } } });
  return model;
}

function milestone(order = 0, scenarioStage?: PBLMilestone['scenarioStage']): PBLMilestone {
  return {
    id: 'm' + order,
    title: 'Stage ' + order,
    order,
    scenarioStage,
    status: order === 0 ? 'active' : 'locked',
    microtasks: [
      {
        id: 't' + order,
        title: 'Step ' + order,
        order: 0,
        status: order === 0 ? 'in_progress' : 'todo',
        assignee: 'user',
        hints: [],
      },
    ],
    documents: [],
  };
}

function lesson(): PBLProjectV2 {
  return {
    title: 'Interviews',
    description: 'Prepare interview questions and practise them.',
    language: 'en-US',
    uiPhase: 'workspace',
    proficiency: 'intermediate',
    tags: [],
    status: 'active',
    roles: [{ id: 'mentor', type: 'instructor', name: 'Instructor' }],
    threads: [{ agentId: 'mentor', messages: [] }],
    milestones: [milestone()],
    evaluations: [],
    submissions: [],
    engagementEvents: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

// Model calls can run in a later process. Round-trip every checkpoint.
function resume(result: TeachingResult) {
  const { project, next }: TeachingResult = JSON.parse(JSON.stringify(result));
  if (!next) throw new Error('Missing continuation');
  return runTeachingStep(project, next, { workspaceId: 'school' });
}

const submit = {
  action: 'submit',
  kind: 'text',
  microtaskId: 't0',
  content: 'What motivates you?',
} as const;
const confirm = { action: 'complete_pending_task' } as const;
const pass = '{"feedback":"A focused question.","score":82}';
const stage = '{"feedback":"Good interview design.","stars":4}';
const final = '{"feedback":"You mastered the interview.","stars":4}';

describe('Guided teaching', () => {
  beforeEach(() => resolve.mockReset());

  it('keeps teaching observations private while preserving the learner report', async () => {
    script(pass);
    const { project } = await resume(prepareTeaching(lesson(), submit));
    const milestone = project.milestones[0];
    const note = 'Internal teaching note';
    milestone.microtasks[0].internalAssessment = { problems: note };
    project.roles[0].systemPrompt = note;
    project.languageDirective = note;
    milestone.completionCriteria = note;
    milestone.microtasks[0].completionReason = note;
    milestone.microtasks[0].engagement = {
      errorCount: 1,
      struggles: [note],
      closingAnswer: note,
      closingQuestion: 'Why?',
      conceptsUnlocked: ['listening'],
      conceptUnlockLabels: { listening: 'Listening' },
    };
    project.pendingTaskCompletion!.reason = note;
    project.threads[0].messages[0].toolCalls = [{ name: 'record_observation', args: { note } }];
    project.engagementEvents.push(
      { id: 'obs', kind: 'observation_error', ts: project.updatedAt, payload: { note } },
      {
        id: 'seal',
        kind: 'stage_synthesis_check',
        ts: project.updatedAt,
        milestoneId: milestone.id,
        payload: { quality: 'strong', note },
      },
    );
    const snapshot = guidedSnapshot({
      id: 'id',
      sceneId: 'scene',
      courseId: 'course',
      seq: 3,
      project,
    });
    expect(JSON.stringify(snapshot)).not.toContain(note);
    const visible = snapshot.view.guided?.project;
    if (!isPBLProjectV2(visible)) throw new Error('Missing learner project');
    expect(visible.proficiencyAssessment).toBeUndefined();
    expect(visible.proficiency).toBe('');
    expect(visible.pendingTaskCompletion?.assessment).toBeUndefined();
    expect(visible.pendingTaskCompletion?.evidence).toBeUndefined();
    expect(snapshot.view.actions).toContain('complete_pending_task');
    expect(computeCompletionStats(visible)).toEqual(computeCompletionStats(project));
    expect(project.engagementEvents.at(-1)?.payload?.note).toBe(note);
    expect(project.proficiencyAssessment).toBeDefined();
  });

  it('greets once, keeps one copy of each learner turn and resets only learner progress', async () => {
    const source = lesson();
    source.uiPhase = 'hero';
    const model = script('Welcome!', 'Try a shorter question.');
    const launch = prepareTeaching(source, { action: 'launch', uiLocale: 'zh-CN' }, [
      {
        sceneId: 'q',
        sceneTitle: 'Previous quiz',
        totalQuestions: 3,
        correctCount: 3,
        incorrectCount: 0,
        unscoredCount: 0,
        accuracy: 1,
      },
    ]);
    expect(launch.next).toMatchObject({ kind: 'instructor', phase: 'greeting' });
    expect(launch.project).toMatchObject({ language: 'zh-CN', uiPhase: 'workspace' });
    expect(launch.project.proficiencyAssessment).toBeDefined();
    expect(prepareTeaching(launch.project, { action: 'reset' }).project.uiPhase).toBe('hero');
    expect(source.uiPhase).toBe('hero');
    expect(resolve).not.toHaveBeenCalled();
    const greeting = await resume(launch);
    expect(resolve).toHaveBeenCalledWith({
      stage: 'pbl-v2-runtime:open-task',
      workspaceId: 'school',
    });
    expect(prepareTeaching(greeting.project, { action: 'launch' }).next).toBeUndefined();

    const ask = { action: 'message', microtaskId: 't0', text: 'Would this be too long?' } as const;
    expect(() => prepareTeaching(greeting.project, { ...ask, microtaskId: 'old' })).toThrow(
      GuidedActionError,
    );
    const accepted = prepareTeaching(greeting.project, ask);
    expect(accepted.next).not.toHaveProperty('text');
    expect(accepted.project.threads[0].messages.at(-1)?.content).toBe(ask.text);
    const reply = await resume(accepted);
    expect(reply.project.threads[0].messages.map((m) => m.content)).toEqual([
      'Welcome!',
      ask.text,
      'Try a shorter question.',
    ]);
    expect(JSON.stringify(model.doStreamCalls[1].prompt).split(ask.text)).toHaveLength(2);
    expect(reply.project.engagementEvents.filter((e) => e.kind === 'learner_turn')).toHaveLength(1);
    expect(reply.project.proficiencyAssessment?.turnsSinceRetier).toBe(1);
    expect(reply.next).toBeUndefined();
    const fresh = prepareTeaching(reply.project, { action: 'reset' });
    expect(fresh.project).toMatchObject({
      uiPhase: 'hero',
      runtimeResetEpoch: 1,
      threads: [{ messages: [] }],
    });
    expect(fresh.project.proficiency).toBe(reply.project.proficiency);
    expect(reply.project.threads[0].messages).toHaveLength(3);
  });

  it('checks the accepted submission, waits for confirmation and evaluates a final milestone then the project', async () => {
    script(pass, stage, final);
    const input = prepareTeaching(lesson(), submit);
    expect(input.next).toEqual({
      kind: 'eval-task',
      microtaskId: 't0',
      submissionId: input.project.submissions[0].id,
    });
    expect(() => prepareTeaching(input.project, confirm)).toThrow(GuidedActionError);
    const reviewed = await resume(input);
    expect(reviewed.next).toBeUndefined();
    expect(reviewed.project.status).toBe('active');
    expect(reviewed.project.pendingTaskCompletion).toMatchObject({ microtaskId: 't0' });
    const advanced = prepareTeaching(reviewed.project, confirm);
    expect(advanced.project.pendingTaskCompletion).toBeUndefined();
    expect(advanced.next).toEqual({ kind: 'eval-milestone', milestoneId: 'm0' });
    expect(() => prepareTeaching(advanced.project, confirm)).toThrow(GuidedActionError);
    const reflection = await resume(advanced);
    expect(reflection.next).toEqual({ kind: 'eval-final' });
    const completed = await resume(reflection);
    expect(completed.project.status).toBe('completed');
    expect(completed.project.evaluations.map((e) => e.kind)).toEqual([
      'task',
      'milestone',
      'final',
    ]);
    expect(completed.next).toBeUndefined();
    const { view } = guidedSnapshot({
      id: 'id',
      courseId: 'course',
      sceneId: 'scene',
      seq: 4,
      project: completed.project,
    });
    expect(view.reportAvailable).toBe(false);
    expect(view.guided?.project.evaluations).toEqual(completed.project.evaluations);
    // Legacy completed projects with no report aren't an invitation to regrade.
    const history = prepareTeaching(
      { ...completed.project, evaluations: [] },
      { action: 'launch' },
    );
    expect(history.next).toBeUndefined();
    expect(allowedGuidedActions(history.project)).toEqual(['launch', 'reset']);
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it('invalidates a pass on resubmission and gives revision guidance without another model call', async () => {
    const model = script(
      pass,
      '{"feedback":"Give the question context.","score":43}',
      'Try adding an example.',
    );
    const first = await resume(prepareTeaching(lesson(), submit));
    // Historic browser clocks can be ahead of the server.
    first.project.submissions[0].createdAt = '2199-01-01T00:00:00.000Z';
    first.project.evaluations[0].createdAt = '2199-01-01T00:05:00.000Z';
    const replacement = prepareTeaching(first.project, { ...submit, content: 'Why?' });
    expect(replacement.project.pendingTaskCompletion).toBeUndefined();
    const second = await resume(replacement);
    expect(second.project.submissions).toHaveLength(2);
    expect(second.project.threads[0].messages.at(-1)?.content).toContain('Submit the revision');
    expect(() => prepareTeaching(second.project, confirm)).toThrow(GuidedActionError);
    expect(model.doStreamCalls).toHaveLength(2);
    expect(JSON.stringify(model.doStreamCalls[1].prompt)).not.toContain(submit.content);
    await resume(
      prepareTeaching(second.project, {
        action: 'message',
        microtaskId: 't0',
        text: 'How can I improve the latest draft?',
      }),
    );
    const prompt = JSON.stringify(model.doStreamCalls[2].prompt);
    expect(prompt).toContain('Why?');
    expect(prompt).toContain('Give the question context.');
    expect(prompt).not.toContain(submit.content);
    expect(prompt).not.toContain('A focused question.');
    expect(second.project.submissions[0]).toEqual(first.project.submissions[0]);
  });

  it('retries only the missing reflection and keeps the original confirmation and score', async () => {
    script(pass, '   ', stage);
    const reviewed = await resume(prepareTeaching(lesson(), submit));
    const confirmed = prepareTeaching(reviewed.project, confirm);
    await expect(resume(confirmed)).rejects.toThrow('EMPTY_EVALUATION');
    expect(confirmed.project.evaluations.map((e) => e.kind)).toEqual(['task']);
    const recovery = await resume(confirmed);
    expect(recovery.project.evaluations.map((e) => e.kind)).toEqual(['task', 'milestone']);
    expect(recovery.next).toEqual({ kind: 'eval-final' });
  });

  it('opens the next task immediately, but leaves a milestone handover to the learner', async () => {
    script(pass, 'Next question.', pass, stage, 'Welcome to practice.');
    const project = lesson();
    project.milestones[0].microtasks.push({ ...milestone(2).microtasks[0], order: 1 });
    project.milestones.push(milestone(1));
    const first = await resume(prepareTeaching(project, submit));
    const open = prepareTeaching(first.project, confirm);
    expect(open.next).toMatchObject({ kind: 'instructor', phase: 'setup', microtaskId: 't2' });
    const second = await resume(open);
    const passed = await resume(prepareTeaching(second.project, { ...submit, microtaskId: 't2' }));
    const handover = await resume(prepareTeaching(passed.project, confirm));
    expect(handover.next).toBeUndefined();
    expect(allowedGuidedActions(handover.project)).toEqual([
      'launch',
      'reset',
      'continue_handover',
    ]);
    const next = prepareTeaching(handover.project, { action: 'continue_handover' });
    expect(next.next).toMatchObject({ kind: 'instructor', phase: 'setup', microtaskId: 't1' });
    expect((await resume(next)).project.threads[0].messages.at(-1)?.content).toBe(
      'Welcome to practice.',
    );
  });

  it('opens the simulator only after the last preparation task', () => {
    const project = lesson();
    project.scenario = {
      setting: 'Interview',
      characters: [{ id: 'guest', name: 'Jo', persona: 'Guest' }],
    };
    project.milestones = [milestone(0, 'prep'), milestone(1, 'roleplay'), milestone(2, 'wrapup')];
    project.milestones[0].microtasks.push({ ...milestone(3).microtasks[0], order: 1 });
    const enter = { action: 'enter_scenario' } as const;
    const prep = prepareTeaching(project, enter);
    expect(prep.next).toBeUndefined();
    expect(prep.project.milestones[0].microtasks.map((t) => t.status)).toEqual([
      'completed',
      'in_progress',
    ]);
    expect(allowedGuidedActions(prep.project)).toContain('enter_scenario');
    expect(prepareTeaching(prep.project, enter).next).toMatchObject({
      kind: 'simulator',
      phase: 'greeting',
    });
  });

  it('keeps scenario acts separate and completes only after instructor debrief', async () => {
    const model = script('I enjoy my job.', 'What else?', 'Yes.', 'Good listening.', final);
    const lessonWithActs = lesson();
    lessonWithActs.scenario = {
      setting: 'Interview room',
      characters: [{ id: 'guest', name: 'Jo', persona: 'A guest', openingLine: 'Hi!' }],
    };
    lessonWithActs.milestones = [
      milestone(0, 'prep'),
      milestone(1, 'roleplay'),
      milestone(2, 'roleplay'),
      milestone(3, 'wrapup'),
    ];
    lessonWithActs.scenario.characters[0].boundaries = 'Private character rules';
    Object.assign(lessonWithActs.milestones[1].microtasks[0], {
      characterObjective: 'Private motivation',
      successWhen: 'Ask about work',
      completionCriteria: 'Private superseded instruction',
      skillFocus: 'Listening',
      learnerBrief: 'Get to know Jo.',
    });
    lessonWithActs.milestones[2].microtasks[0].completionCriteria = 'Ask for a recommendation';
    function visible(project: PBLProjectV2) {
      const snapshot = guidedSnapshot({ id: 'id', sceneId: 's', courseId: 'c', seq: 1, project });
      expect(JSON.stringify(snapshot)).not.toMatch(
        /Private|characterObjective|successWhen|completionCriteria/,
      );
      const result = snapshot.view.guided?.project;
      if (!isPBLProjectV2(result)) throw new Error('Missing learner project');
      return result;
    }
    const before = structuredClone(lessonWithActs);
    const preview = visible(lessonWithActs);
    expect(preview.milestones[1].microtasks[0]).toMatchObject({
      skillFocus: 'Listening',
      learnerBrief: 'Get to know Jo.',
    });
    expect(JSON.stringify(preview)).not.toMatch(/Ask about work|Ask for a recommendation/);
    expect(lessonWithActs).toEqual(before);
    const enter = prepareTeaching(lessonWithActs, { action: 'enter_scenario' });
    expect(enter.next).toMatchObject({ kind: 'simulator', phase: 'greeting' });
    // Imported work can contain only the old transition divider.
    expect(prepareTeaching(enter.project, { action: 'launch' }).next).toEqual(enter.next);
    const start = await resume(enter);
    expect(prepareTeaching(start.project, { action: 'launch' }).next).toBeUndefined();
    const finish = { action: 'complete_act' } as const;
    expect(() => prepareTeaching(start.project, finish)).toThrow(GuidedActionError);
    const ask = { action: 'message', text: 'Do you like your job?', microtaskId: 't1' } as const;
    const response = await resume(prepareTeaching(start.project, ask));
    const simulated = response.project.threads.find((t) => t.agentId === PBL_SIMULATOR_AGENT_ID);
    expect(simulated?.messages.map((m) => m.content)).toEqual(['Hi!', ask.text, 'I enjoy my job.']);
    expect(JSON.stringify(model.doStreamCalls[0].prompt).split(ask.text)).toHaveLength(2);
    expect(JSON.stringify(model.doStreamCalls[0].prompt)).toContain('Private motivation');
    const act2 = await resume(prepareTeaching(response.project, finish));
    expect(() => prepareTeaching(act2.project, finish)).toThrow(GuidedActionError);
    const response2 = await resume(
      prepareTeaching(act2.project, { ...ask, microtaskId: 't2', text: 'Would you recommend it?' }),
    );
    const wrapup = prepareTeaching(response2.project, finish);
    expect(wrapup.next).toMatchObject({ kind: 'instructor', phase: 'setup', microtaskId: 't3' });
    expect(needsInitialOpener(wrapup.project)).toBe(true);
    expect(prepareTeaching(wrapup.project, { action: 'launch' }).next).toEqual(wrapup.next);
    const debrief = await resume(wrapup);
    expect(needsInitialOpener(debrief.project)).toBe(false);
    expect(debrief.next).toEqual({ kind: 'eval-final' });
    const report = await resume(debrief);
    expect(report.project.status).toBe('completed');
    expect(report.project.evaluations.map((e) => e.kind)).toEqual(['final']);
    // A report without structured verdicts still shows the goals of both acts.
    expect(computeCompletionStats(visible(report.project))).toEqual(
      computeCompletionStats(report.project),
    );
    expect(computeCompletionStats(visible(report.project))).toMatchObject({
      goalScaffold: [
        { goals: [{ goal: 'Ask about work', skillFocus: 'Listening' }] },
        { goals: [{ goal: 'Ask for a recommendation' }] },
      ],
    });
    report.project.evaluations[0].actGoals = [
      {
        milestoneId: 'm1',
        actTitle: 'Stage 1',
        goals: [{ goal: 'Ask about work', status: 'achieved' }],
      },
    ];
    const scored = visible(report.project);
    expect(scored).not.toHaveProperty('goalScaffold');
    expect(computeCompletionStats(scored)).toEqual(computeCompletionStats(report.project));
    const fresh = prepareTeaching(report.project, { action: 'reset' }).project;
    expect(JSON.stringify(visible(fresh))).not.toMatch(/Ask about work|Ask for a recommendation/);
  });

  it('cannot complete a role-play act by passing a file review instead of participating', async () => {
    const project = lesson();
    project.scenario = {
      setting: 'Interview',
      characters: [{ id: 'guest', name: 'Jo', persona: 'Guest' }],
    };
    project.milestones = [milestone(0, 'prep'), milestone(1, 'roleplay'), milestone(2, 'wrapup')];
    script('Hello!', pass);
    const start = await resume(prepareTeaching(project, { action: 'enter_scenario' }));
    const result = await resume(prepareTeaching(start.project, { ...submit, microtaskId: 't1' }));
    expect(result.project.evaluations[0].score).toBe(82);
    expect(result.project.pendingTaskCompletion).toBeUndefined();
    expect(allowedGuidedActions(result.project)).not.toContain('complete_act');
    expect(() => prepareTeaching(result.project, confirm)).toThrow(GuidedActionError);
    const first = result.project;
    first.evaluations[0].createdAt = '2199-01-01T00:00:00.000Z';
    const model = script();
    resolve.mockResolvedValueOnce({ model, modelInfo: { capabilities: { vision: false } } });
    const image = prepareTeaching(first, {
      ...submit,
      microtaskId: 't1',
      kind: 'file',
      content: '',
      mimeType: 'image/png',
      fileAssetId: 'photo',
    });
    const ungraded = await resume(image);
    const { view } = guidedSnapshot({
      id: 'study',
      sceneId: 'scene',
      courseId: 'course',
      seq: 8,
      project: ungraded.project,
    });
    expect(view.guided).toMatchObject({ failureCode: 'IMAGE_NEEDS_CAPTION', retryable: false });
    expect(view.actions).toContain('submit');
    expect(view.actions).not.toContain('complete_act');
    expect(ungraded.project.evaluations).toHaveLength(1);
    expect(image.project.submissions.at(-1)?.review).toBeUndefined();
    expect(taskEvaluationStatusForMicrotask(ungraded.project, 't1')).not.toContain('82');
    script(pass);
    const revised = await resume(
      prepareTeaching(ungraded.project, { ...submit, microtaskId: 't1' }),
    );
    expect(
      guidedSnapshot({
        id: 'study',
        sceneId: 'scene',
        courseId: 'course',
        seq: 11,
        project: revised.project,
      }).view.guided?.failureCode,
    ).toBeUndefined();
  });

  it('accepts extracted document text and inline images, but no external URLs or oversized files', async () => {
    const source = lesson();
    const file = {
      ...submit,
      kind: 'file',
      mimeType: 'application/pdf',
      filename: 'notes.pdf',
      uiLocale: 'zh-CN',
    } as const;
    const pdf = prepareTeaching(source, file);
    expect(pdf.project.threads[0].messages[0].content).toContain('notes.pdf');
    expect(() =>
      prepareTeaching(source, { ...file, content: 'x'.repeat(5 * 1024 * 1024 + 1) }),
    ).toThrow(GuidedActionError);
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } })
      .png()
      .toBuffer();
    const image = {
      ...file,
      content: '',
      filename: 'work.png',
      mimeType: 'image/png',
      fileUrl: 'data:image/png;base64,' + png.toString('base64'),
    };
    for (const fileUrl of [
      'https://example.com/work.png',
      '/api/storage/other',
      'data:image/png;base64,PHN2Zz4=',
      image.fileUrl + 'A'.repeat(3 * 1024 * 1024),
    ]) {
      expect(() => prepareTeaching(source, { ...image, fileUrl })).toThrow(GuidedActionError);
    }
    const privateImage = { ...image, fileAssetId: 'private-image', fileUrl: undefined };
    for (const invalid of [
      { ...privateImage, fileUrl: image.fileUrl },
      { ...privateImage, kind: 'text' as const },
      { ...file, fileAssetId: 'private-pdf', content: ' ' },
    ]) {
      expect(() => prepareTeaching(source, invalid)).toThrow(GuidedActionError);
    }
    const model = script(pass);
    const accepted = prepareTeaching(source, image);
    const grade = await resume(accepted);
    expect(grade.project.evaluations[0].score).toBe(82);
    expect(JSON.stringify(model.doStreamCalls[0].prompt)).toContain('image/png');

    resolve.mockResolvedValueOnce({ model, modelInfo: { capabilities: { vision: false } } });
    const needsCaption = await resume(prepareTeaching(source, privateImage));
    expect(needsCaption.next).toBeUndefined();
    expect(needsCaption.project.evaluations).toHaveLength(0);
    expect(needsCaption.project.threads[0].messages.at(-1)?.roleType).toBe('instructor');
    expect(allowedGuidedActions(needsCaption.project)).toContain('submit');
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it('leaves the checkpoint untouched when a turn is interrupted or the provider fails', async () => {
    const input = prepareTeaching(lesson(), submit);
    const before = structuredClone(input);
    await expect(
      runTeachingStep(input.project, input.next!, { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(resolve).not.toHaveBeenCalled();
    resolve.mockRejectedValueOnce(new Error('Provider unavailable'));
    await expect(resume(input)).rejects.toThrow('Provider unavailable');
    expect(input).toEqual(before);
    script(pass);
    const retried = await resume(input);
    expect(retried.project.submissions).toHaveLength(1);
    expect(retried.project.evaluations).toHaveLength(1);
  });
});

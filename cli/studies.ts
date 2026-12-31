/** Learning one course scene, one explicit learner action at a time. */
import type { PblHistory, PblStudy, PblStudyFrame } from '../runtime/contract/generated/sdk';

import { usage, wholeNumber, type Command, type Values } from './command';
import { EXIT } from './errors';
import { plain, prose } from './output';
import {
  byId,
  confirmed,
  flag,
  hash,
  id,
  number,
  read,
  required,
  text,
  write,
} from './study-command';
import { guidedStudyText } from './study-guided-view';
import { WORKSPACE_COMMANDS, WORKSPACE_HELP } from './study-workspace';

export const STUDY_HELP = `  studies samples              List the installed project samples
  studies sample               Create a course (--project <name> --version <version>)
  studies project <course> <scene>   Preview the project and find the current study
  studies open <course> <scene>      Open or resume using the scene id from "courses show"
  studies activity <course> <scene>  Record a visit without starting a study
  studies onboard <id>         Acknowledge the introduction
  studies show <id>            Current revision, stage, messages and actions
  studies follow <id>          Follow snapshots until Ctrl-C (--after <n>)

  Guided projects and role-plays (use --revision <n> from "studies show"):
  studies launch <id>          Enter or resume the classroom
  studies message <id> <task> <text>   Talk to the instructor or a character
  studies submit <id> <task> <text> [--material <id>]   Submit work for review
  studies confirm-task <id>    Confirm a completed task
  studies continue-milestone <id>   Continue after milestone feedback
  studies enter-scenario <id>  Move from preparation to role-play
  studies finish-act <id>      End the current act
  studies resume-step <id>     Retry interrupted teaching without resubmitting
  studies restart <id> --yes   Discard progress and start over
  Read final feedback with "studies show". Use --locale <tag> to set the language.

  Programming projects:
  studies history <id> <session> --through <n> [--before <n>]
  studies board <id> <session> --seq <n>
  studies file <id> <path>     Read the file and its hash
  studies report <id>          Read the report without requesting analysis
  studies analyze <id>         Request report analysis
  studies reset <id> --yes     Retire the study if allowed

  Learning actions take --revision <n> from "studies show" and optional --locale (e.g. zh-CN):
  studies prepare <id>         Prepare the project environment
  studies begin <id>           Start the stage opening (--resume to resume it)
  studies chat <id> <message>  Send a message
  studies cancel <id>          Stop the observed reply
  studies retry <id>           Retry a teaching turn [--evaluation <id>]
      --session <id> --input <n>  Target a turn for chat, cancel or retry
  studies save <id> <path> <text> --hash <hash>
  studies checkpoint <id>      Checkpoint the saved workspace
  studies decide <id> <decision> <answer> [--rationale <text>]
  studies quiz <id> <answers>  Zero-based option numbers, e.g. 2,0,1
  studies compile <id>         Build the saved project
  studies evaluate <id>        Submit it for formal assessment
  studies repair <id> <evaluation>  Request help with that assessment
  studies next <id>            Confirm progress [--hash <plan-hash>]
${WORKSPACE_HELP}
  To retry a write use --key <uuid> with the original arguments, revision and locale.`;

const scene = ['<course>', '<scene>'];
const target = ([courseId, sceneId]: string[]) => ({ courseId, sceneId });
const progress = { revision: text, locale: text };
const turn = { ...progress, session: text, input: text };
const at = (values: Values) => ({
  revision: number(values, 'revision'),
  uiLocale: values.locale as string | undefined,
});
const current = ([id]: string[], values: Values) => ({ id, body: at(values) });

function submissionKind(values: Values) {
  const ids = values.material as string[] | undefined;
  if (!ids) return { kind: 'text' as const };
  if (ids.length !== 1 || !ids[0].trim())
    throw usage('studies submit accepts only one --material <id>');
  return { kind: 'file' as const, materialId: ids[0] };
}

function expectedTurn(values: Values) {
  if (values.session === undefined && values.input === undefined) return;
  return { sessionId: required(values, 'session'), inputSeq: number(values, 'input') };
}

const continued = (text: string) => text.replaceAll('\n', '\n  ');

function conversation(entries: PblHistory['conversation']) {
  return entries
    .flatMap(({ speaker, parts }) => {
      const body = parts
        .flatMap((part) => (part.kind === 'text' && part.text?.trim() ? [part.text] : []))
        .join('\n');
      return body ? [`${plain(speaker)}: ${continued(body)}`] : [];
    })
    .join('\n');
}

// Format the control offered by the Runtime, including any retry precondition.
function studyControl({
  actions,
  id,
  revision,
  canResumeOpening,
  repairAction,
  roleRun,
}: PblStudy['view']) {
  const command = (name: string, args = '') =>
    `openmaic studies ${name} ${plain(id)}${args} --revision ${revision}`;
  if (actions.includes('prepare')) return command('prepare');
  if (actions.includes('begin')) return command('begin', canResumeOpening ? ' --resume' : '');
  if (actions.includes('repair') && repairAction)
    return command('repair', ` ${plain(repairAction.evaluationId)}`);
  if (!actions.includes('retry')) return;
  if (repairAction?.type === 'retry')
    return command('retry', ` --evaluation ${plain(repairAction.evaluationId)}`);
  const paused = roleRun?.pausedTurn;
  return command(
    'retry',
    paused ? ` --session ${plain(paused.sessionId)} --input ${paused.inputSeq}` : '',
  );
}

function studyText({ view }: PblStudy) {
  if (view.guided) return guidedStudyText(view);
  const { state, activeTeachingTurn: turn, evaluation, explainBoard, lastTestResult } = view;
  const { milestoneId } = state.position;
  const tests = milestoneId ? state.collected?.[milestoneId]?.tests : null;
  return [
    `${plain(view.title)} (${plain(view.id)})   revision ${view.revision}`,
    [state.status, state.position.milestoneId, view.stage.kind, view.role, view.busy && 'busy']
      .filter(Boolean)
      .map(plain)
      .join(' · '),
    view.environment &&
      `Environment: ${plain(view.environmentId)} (${plain(view.environment.state)})`,
    view.files?.length && `Files: ${view.files.map(plain).join(', ')}`,
    ...(view.conversation?.length
      ? [conversation(view.conversation)]
      : view.messages.map((m) => `${plain(m.role)}: ${continued(m.text)}`)),
    ...(view.conversationHistory?.map(
      (page) => `History: ${plain(page.role)}  ${plain(page.sessionId)} --through ${page.through}`,
    ) ?? []),
    explainBoard?.delivery &&
      explainBoard.lastSeq !== null &&
      `Board: ${plain(explainBoard.delivery.sessionId)} --seq ${explainBoard.lastSeq}`,
    ...view.decisions.flatMap((d) => [
      `${plain(d.id)}: ${plain(d.prompt)}`,
      ...(d.responseType === 'text'
        ? [`  Free text: ${plain(d.responseLabel) || '<answer>'}`]
        : d.options.map((o) => `  ${plain(o.id)}  ${plain(o.label)}`)),
      d.requiresRationale && `  Required: --rationale ${plain(d.rationaleLabel) || '<text>'}`,
    ]),
    ...view.questions.flatMap(({ q, options, feedback }) => [
      plain(q),
      ...options.map((o, i) => `  ${i}  ${plain(o)}`),
      feedback &&
        `  ${feedback.passed ? 'Correct' : 'Incorrect'}${feedback.selectedAnswer === undefined ? '' : ` (${feedback.selectedAnswer})`}  ${plain(feedback.explanation)}`.trimEnd(),
    ]),
    turn && `Turn: --session ${plain(turn.sessionId)} --input ${turn.inputSeq}`,
    evaluation &&
      `${evaluation.purpose === 'compile' ? 'Build' : 'Assessment'}: ${plain(evaluation.id)}  ${plain(evaluation.state)}\n  ${continued(evaluation.stdout)}\n  ${continued(evaluation.stderr)}`,
    view.testedVersion === 'changed' &&
      'Files changed since the last assessment. Run the assessment again.',
    tests &&
      `Result: ${plain(tests.id)}  ${tests.status}\n  ${continued(tests.publicFeedback ?? '')}`,
    !tests &&
      lastTestResult &&
      `Previous result (current files unverified): ${plain(lastTestResult.id)}  ${lastTestResult.status}\n  ${continued(lastTestResult.publicFeedback ?? '')}`,
    view.reportAvailable && 'Report available',
    view.actions.length && `Actions: ${view.actions.map(plain).join(', ')}`,
    view.planApprovalHash && `Plan approval: next --hash ${plain(view.planApprovalHash)}`,
    studyControl(view),
  ]
    .filter(Boolean)
    .join('\n');
}

const follow: Command = {
  resource: 'study',
  arguments: id,
  options: { after: text },
  async run({ connection, out }, [id], values) {
    const frames = connection.frames<PblStudyFrame>(
      (client, afterSeq, options) => client.streamPblStudyEvents({ id, afterSeq }, options),
      wholeNumber(values, 'after') ?? 0,
    );
    for await (const frame of frames) {
      if (out.json) out.result(frame, '');
      else if (frame.type === 'snapshot') out.result(frame, prose(studyText(frame)));
    }
    return EXIT.ok;
  },
};

export const STUDY_COMMANDS: Record<string, Command> = {
  'studies samples': read(
    [],
    {},
    () => ({}),
    (c) => c.listPblSamples,
    ({ samples }) =>
      samples
        .map(({ ref, language, title }) => `${ref.id}  ${ref.version}  ${language}  ${title}`)
        .join('\n'),
  ),
  'studies sample': write(
    [],
    { project: text, version: text },
    (_, values, key) => ({
      body: {
        id: `pbl-${key}`,
        project:
          values.project === undefined && values.version === undefined
            ? undefined
            : { id: required(values, 'project'), version: required(values, 'version') },
      },
    }),
    (c) => c.createPblSample,
  ),
  'studies project': read(
    scene,
    {},
    target,
    (c) => c.getPblProject,
    ({ hero, studyId }) =>
      [hero.title, hero.description, studyId && `Study: ${studyId}`].filter(Boolean).join('\n'),
  ),
  'studies open': write(
    scene,
    {},
    (args) => ({ body: target(args) }),
    (c) => c.openPblStudy,
  ),
  'studies activity': write(
    scene,
    {},
    (args) => ({ body: target(args) }),
    (c) => c.recordPblActivity,
  ),
  'studies onboard': write(id, {}, byId, (c) => c.completePblOnboarding),
  'studies show': read(id, {}, byId, (c) => c.getPblStudy, studyText),
  'studies follow': follow,
  'studies launch': write(id, progress, current, (c) => c.launchPblStudy),
  'studies message': write(
    [...id, '<task>', '<text>'],
    progress,
    ([id, microtaskId, text], v) => ({ id, body: { ...at(v), microtaskId, text } }),
    (c) => c.messagePblStudy,
  ),
  'studies submit': write(
    [...id, '<task>', '<text>'],
    { ...progress, material: { ...text, multiple: true } },
    ([id, microtaskId, content], v) => ({
      id,
      body: { ...at(v), microtaskId, content, ...submissionKind(v) },
    }),
    (c) => c.submitPblStudy,
  ),
  'studies confirm-task': write(id, progress, current, (c) => c.confirmPblTask),
  'studies continue-milestone': write(id, progress, current, (c) => c.continuePblMilestone),
  'studies enter-scenario': write(id, progress, current, (c) => c.enterPblScenario),
  'studies finish-act': write(id, progress, current, (c) => c.finishPblAct),
  'studies resume-step': write(id, progress, current, (c) => c.resumePblStep),
  'studies restart': write(
    id,
    { ...progress, yes: flag },
    (args, v) => {
      confirmed(v);
      return current(args, v);
    },
    (c) => c.restartPblProject,
  ),
  'studies history': read(
    [...id, '<session>'],
    { through: text, before: text },
    ([id, sessionId], v) => ({
      id,
      sessionId,
      through: number(v, 'through'),
      before: wholeNumber(v, 'before'),
    }),
    (c) => c.getPblHistory,
    (page) =>
      [
        conversation(page.conversation),
        page.nextBefore !== null && `Earlier: --before ${page.nextBefore}`,
      ]
        .filter(Boolean)
        .join('\n'),
  ),
  'studies board': read(
    [...id, '<session>'],
    { seq: text },
    ([id, boardSession], v) => ({
      id,
      boardSession,
      seq: v.seq === '-1' ? -1 : number(v, 'seq'),
    }),
    (c) => c.getPblBoard,
    (board) => JSON.stringify(board, null, 2),
  ),
  'studies file': read(
    [...id, '<path>'],
    {},
    ([id, path]) => ({ id, path }),
    (c) => c.getPblFile,
    (file) => `Hash: ${file.hash}\n${file.text}`,
  ),
  'studies report': read(
    id,
    {},
    byId,
    (c) => c.getPblReport,
    ({ project, analysis, milestones }) =>
      [
        project.title,
        ...milestones.map((m) => `${m.title}: ${m.status}`),
        analysis?.status,
        ...(analysis?.findings.map((f) => `${f.title}: ${f.detail}`) ?? []),
      ]
        .filter(Boolean)
        .join('\n'),
  ),
  'studies analyze': write(id, {}, byId, (c) => c.requestPblReport),
  'studies reset': write(
    id,
    { yes: flag },
    (args, v) => {
      confirmed(v);
      return byId(args);
    },
    (c) => c.resetPblStudy,
  ),

  'studies prepare': write(id, progress, current, (c) => c.preparePblStudy),
  'studies begin': write(
    id,
    { ...progress, resume: flag },
    ([id], v) => ({
      id,
      body: { ...at(v), resumeOpening: v.resume ? (true as const) : undefined },
    }),
    (c) => c.beginPblStudy,
  ),
  'studies chat': write(
    [...id, '<message>'],
    turn,
    ([id, text], v) => ({
      id,
      body: { ...at(v), text, expectedTurn: expectedTurn(v) },
    }),
    (c) => c.chatPblStudy,
  ),
  'studies cancel': write(
    id,
    turn,
    ([id], v) => ({
      id,
      body: { ...at(v), expectedTurn: expectedTurn(v) },
    }),
    (c) => c.cancelPblStudy,
  ),
  'studies retry': write(
    id,
    { ...turn, evaluation: text },
    ([id], v) => ({
      id,
      body: {
        ...at(v),
        expectedTurn: expectedTurn(v),
        evaluationId: v.evaluation as string | undefined,
      },
    }),
    (c) => c.retryPblStudy,
  ),
  'studies save': write(
    [...id, '<path>', '<text>'],
    { ...progress, hash: text },
    ([id, path, text], v) => ({
      id,
      body: { ...at(v), path, text, expectedHash: hash(v) },
    }),
    (c) => c.savePblStudy,
  ),
  'studies checkpoint': write(id, progress, current, (c) => c.checkpointPblStudy),
  'studies decide': write(
    [...id, '<decision>', '<answer>'],
    { ...progress, rationale: text },
    ([id, decisionId, chosen], v) => ({
      id,
      body: { ...at(v), decisionId, chosen, rationale: v.rationale as string | undefined },
    }),
    (c) => c.decidePblStudy,
  ),
  'studies quiz': write(
    [...id, '<answers>'],
    progress,
    ([id, answers], v) => {
      if (!/^\d{1,9}(,\d{1,9})*$/.test(answers))
        throw usage('Give the option numbers as a list, e.g. 2,0,1');
      return { id, body: { ...at(v), answers: answers.split(',').map(Number) } };
    },
    (c) => c.quizPblStudy,
  ),
  'studies compile': write(id, progress, current, (c) => c.compilePblStudy),
  'studies evaluate': write(id, progress, current, (c) => c.evaluatePblStudy),
  'studies repair': write(
    [...id, '<evaluation>'],
    progress,
    ([id, evaluationId], v) => ({
      id,
      body: { ...at(v), evaluationId },
    }),
    (c) => c.repairPblStudy,
  ),
  'studies next': write(
    id,
    { ...progress, hash: text },
    ([id], v) => ({
      id,
      body: { ...at(v), expectedHash: v.hash === undefined ? undefined : hash(v) },
    }),
    (c) => c.nextPblStudy,
  ),
  ...WORKSPACE_COMMANDS,
};

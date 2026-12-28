import { Type, type TSchema } from 'typebox';

import type { OperationDefinition } from './routes';
import { CommandReceipt, Seq } from './schema/common';
import {
  PblBoard,
  PblFile,
  PblHistory,
  PblProject,
  PblReport,
  PblScene,
  PblStudy,
  PblStudyFrame,
  PblStudyReceipt,
  SampleReference,
  StudyId,
  studyBodies,
} from './schema/pbl-studies';

const root = '/v1/pbl-studies';
const study = root + '/{id}';
const params = Type.Object({ id: StudyId });
const tag = 'pbl-studies';
const read = <T extends TSchema>(path: string, summary: string, schema: T) =>
  ({
    method: 'GET',
    path,
    tag,
    summary,
    response: { kind: 'json', status: 200, schema, description: summary },
    errors: [400, 403, 404, 409],
  }) as const;
const command = {
  method: 'POST',
  tag,
  command: true,
  errors: [400, 403, 404, 409, 413, 429, 503],
  response: {
    kind: 'json',
    status: 202,
    schema: CommandReceipt,
    description: 'The accepted command',
  },
} as const;
const action = <T extends TSchema>(name: string, summary: string, body: T) =>
  ({
    ...command,
    params,
    path: study + '/' + name,
    summary,
    body,
    maxBodyBytes: 256_000,
    description:
      'Use a fresh UUID as the Idempotency-Key. Retry the same action with its original key and revision.',
    response: { ...command.response, schema: PblStudyReceipt },
  }) as const;
const positive = Type.Integer({ minimum: 1 });
export const pblStudyOperations = {
  listPblSamples: read(
    root + '/samples',
    'List installed programming samples',
    Type.Object({
      samples: Type.Array(
        Type.Object({ ref: SampleReference, title: Type.String(), language: Type.String() }),
      ),
    }),
  ),
  createPblSample: {
    ...command,
    path: root + '/samples',
    summary: 'Create a course from an installed sample',
    maxBodyBytes: 256_000,
    body: Type.Object(
      {
        id: Type.String({ pattern: '^pbl-[a-f0-9-]{36}$' }),
        project: Type.Optional(SampleReference),
      },
      { additionalProperties: false },
    ),
  },
  getPblProject: {
    ...read(root + '/project', 'Preview a project without starting it', PblProject),
    query: PblScene,
  },
  openPblStudy: {
    ...command,
    path: root,
    summary: 'Open or resume the caller’s study of this scene',
    body: PblScene,
    maxBodyBytes: 256_000,
  },
  recordPblActivity: {
    ...command,
    path: root + '/activity',
    summary: 'Record learner activity without starting a study',
    body: PblScene,
    maxBodyBytes: 4096,
    response: {
      ...command.response,
      schema: Type.Object({
        ...CommandReceipt.properties,
        result: Type.Optional(Type.Object({ recorded: Type.Boolean() })),
      }),
      description: 'The course receipt and, on first acceptance, whether a study was active',
    },
  },
  completePblOnboarding: {
    ...command,
    path: study + '/onboarding',
    params,
    summary: 'Acknowledge the study introduction',
  },
  getPblStudy: { ...read(study + '/snapshot', 'Read the current study', PblStudy), params },
  streamPblStudyEvents: {
    method: 'GET',
    path: study + '/events',
    tag,
    params,
    summary: 'Follow the current study',
    description:
      'Every connection starts from the current snapshot, including when reconnecting at the same revision. Intermediate observations are not replayed.',
    query: Type.Object({ afterSeq: Type.Optional(Seq) }),
    response: {
      kind: 'sse',
      frame: PblStudyFrame,
      description: 'Study snapshots and observations',
    },
    errors: [400, 403, 404],
  },
  getPblHistory: {
    ...read(study + '/history', 'Read an earlier page of a conversation', PblHistory),
    params,
    query: Type.Object({
      sessionId: Type.String({ minLength: 1 }),
      through: positive,
      before: Type.Optional(positive),
    }),
  },
  getPblBoard: {
    ...read(study + '/board', 'Read a saved board', PblBoard),
    params,
    query: Type.Object({
      boardSession: Type.String({ minLength: 1 }),
      seq: Type.Integer({
        minimum: -1,
        description: '-1 requests the board before its first update.',
      }),
    }),
  },
  getPblFile: {
    ...read(study + '/file', 'Read a project file and its content hash', PblFile),
    params,
    query: Type.Object({ path: Type.String({ minLength: 1 }) }),
  },
  getPblReport: {
    ...read(study + '/report', 'Read the stored project report without generating it', PblReport),
    params,
  },
  requestPblReport: {
    ...command,
    params,
    path: study + '/report',
    summary: 'Request analysis of the report',
  },
  resetPblStudy: {
    ...command,
    params,
    path: study + '/reset',
    summary: 'Retire this study when the host permits starting over',
  },
  launchPblStudy: action('launch', 'Enter or resume the project workspace', studyBodies.launch),
  messagePblStudy: action(
    'message',
    'Speak to the current instructor or character',
    studyBodies.message,
  ),
  submitPblStudy: {
    ...action('submit', 'Submit work for the current task', studyBodies.submit),
    // Allow the inline image fallback and JSON encoding overhead. The service
    // independently limits decoded image bytes and the submitted text.
    maxBodyBytes: 10 * 1024 * 1024,
  },
  confirmPblTask: action(
    'confirm-task',
    'Confirm a task marked ready by the instructor',
    studyBodies.progress,
  ),
  continuePblMilestone: action(
    'continue-milestone',
    'Accept a pending handover',
    studyBodies.progress,
  ),
  enterPblScenario: action('enter-scenario', 'Enter the first role-play act', studyBodies.progress),
  finishPblAct: action('finish-act', 'Finish the current role-play act', studyBodies.progress),
  restartPblProject: action(
    'restart',
    'Reset progress at the observed revision',
    studyBodies.progress,
  ),
  resumePblStep: action(
    'resume-step',
    'Retry the failed teaching step without resubmitting',
    studyBodies.progress,
  ),
  preparePblStudy: action('prepare', 'Prepare the project environment', studyBodies.progress),
  beginPblStudy: action('begin', 'Begin or resume the stage opening', studyBodies.begin),
  chatPblStudy: action('chat', 'Send a learner message', studyBodies.chat),
  cancelPblStudy: action('cancel', 'Stop the observed teaching turn', studyBodies.cancel),
  retryPblStudy: action('retry', 'Retry a teaching turn', studyBodies.retry),
  savePblStudy: action('save', 'Save a file against the observed hash', studyBodies.save),
  checkpointPblStudy: action('checkpoint', 'Checkpoint the saved workspace', studyBodies.progress),
  decidePblStudy: action('decide', 'Submit a decision and its rationale', studyBodies.decide),
  quizPblStudy: action('quiz', 'Submit quiz answers', studyBodies.quiz),
  compilePblStudy: action('compile', 'Build the saved project', studyBodies.progress),
  evaluatePblStudy: action(
    'evaluate',
    'Submit the saved project for assessment',
    studyBodies.progress,
  ),
  repairPblStudy: action('repair', 'Request help with a failed assessment', studyBodies.repair),
  nextPblStudy: action('next', 'Advance after learner confirmation', studyBodies.next),
} as const satisfies Record<string, OperationDefinition>;

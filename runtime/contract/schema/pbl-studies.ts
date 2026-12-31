/**
 * A study belongs to the caller and one course scene. The saved scene determines
 * the experience. Clients follow the current actions, never a file format.
 */
import { Type, type Static } from 'typebox';

import { CommandReceipt, Seq } from './common';
import { CourseId } from './courses';

export const PblScene = Type.Object(
  { courseId: CourseId, sceneId: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);
export const StudyId = Type.String({ pattern: '^[0-9a-f-]{36}$' });
export const ContentHash = Type.String({ pattern: '^[0-9a-f]{64}$' });

// A course can refer to a catalog project, an installed asset or an archive entry.
export const ProjectReference = Type.Object(
  {
    id: Type.String({ pattern: '^[a-z0-9-]{1,80}$' }),
    version: Type.String({ pattern: '^[a-zA-Z0-9.-]{1,40}$' }),
    assetId: Type.Optional(Type.String({ minLength: 1 })),
    checksum: Type.Optional(ContentHash),
    packageId: Type.Optional(ContentHash),
  },
  {
    dependentRequired: { assetId: ['checksum'], checksum: ['assetId'] },
    not: { required: ['assetId', 'packageId'] },
  },
);

// Samples are selected from the installed catalog, never from a caller's assets.
export const SampleReference = Type.Pick(ProjectReference, ['id', 'version'], {
  additionalProperties: false,
});

export const PblProject = Type.Object({
  hero: Type.Object({
    title: Type.String(),
    description: Type.String(),
    instructorName: Type.String(),
    milestoneCount: Seq,
    taskCount: Seq,
    gains: Type.Optional(Type.Array(Type.String())),
    learningObjective: Type.Optional(Type.String()),
    finishedWork: Type.Optional(Type.String()),
    scenario: Type.Optional(Type.Object({ characterName: Type.String(), roleplayCount: Seq })),
  }),
  started: Type.Boolean(),
  signInRequired: Type.Optional(Type.Boolean()),
  studyId: Type.Union([StudyId, Type.Null()]),
  reportAvailable: Type.Boolean(),
  companions: Type.Boolean(),
  journey: Type.Optional(Type.String()),
  projectChecksum: Type.Optional(ContentHash),
  previewChecksum: Type.Optional(ContentHash),
});

const turn = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  inputSeq: Type.Integer({ minimum: 1 }),
});
const cursor = Type.Object({
  replyId: Type.String(),
  partId: Type.Union([Type.String(), Type.Null()]),
  offset: Type.Optional(Seq),
});
const entry = Type.Object({
  id: Type.String(),
  speaker: Type.String(),
  commandId: Type.Optional(Type.String()),
  status: Type.Optional(Type.String()),
  parts: Type.Array(Type.Object({ kind: Type.String(), text: Type.Optional(Type.String()) })),
});
export const PblHistory = Type.Object({
  through: Seq,
  nextBefore: Type.Union([Seq, Type.Null()]),
  conversation: Type.Array(entry),
});
export const PblBoard = Type.Object({
  whiteboard: Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()]),
  lastSeq: Type.Union([Seq, Type.Null()]),
  delivery: Type.Optional(Type.Object({ sessionId: Type.String() })),
});
export const PblReport = Type.Object({
  studyId: StudyId,
  revision: Seq,
  requiredComplete: Type.Boolean(),
  project: Type.Object({ id: Type.String(), version: Type.String(), title: Type.String() }),
  milestones: Type.Array(
    Type.Object({
      id: Type.String(),
      title: Type.String(),
      status: Type.String(),
      stages: Type.Array(Type.String()),
    }),
  ),
  counts: Type.Record(Type.String(), Type.Number()),
  truncated: Type.Boolean(),
  analysis: Type.Optional(
    Type.Object({
      status: Type.Union([
        Type.Literal('not_generated'),
        Type.Literal('generating'),
        Type.Literal('ready'),
        Type.Literal('failed'),
      ]),
      generatedAt: Type.Optional(Type.String()),
      canRetry: Type.Boolean(),
      omitted: Type.Boolean(),
      findings: Type.Array(
        Type.Object({
          category: Type.String(),
          title: Type.String(),
          detail: Type.String(),
          evidence: Type.Array(Type.String()),
          quote: Type.Optional(Type.String()),
        }),
      ),
    }),
  ),
});
export const PblFile = Type.Object({
  text: Type.String(),
  hash: ContentHash,
  changes: Type.Array(
    Type.Object({
      start: Seq,
      end: Seq,
      kind: Type.Union([Type.Literal('added'), Type.Literal('modified'), Type.Literal('deleted')]),
    }),
  ),
});

const commandState = Type.Union([
  Type.Literal('starting'),
  Type.Literal('running'),
  Type.Literal('exited'),
  Type.Literal('cancelled'),
  Type.Literal('timed_out'),
  Type.Literal('failed'),
  Type.Literal('unknown'),
]);
export const PblCommandResult = Type.Object({
  id: Type.String(),
  state: commandState,
  stdout: Type.String(),
  stderr: Type.String(),
  exitCode: Type.Union([Type.Integer(), Type.Null()]),
  truncated: Type.Boolean(),
});
export const PblTerminal = Type.Object({
  id: Type.String(),
  state: Type.Union([
    Type.Literal('creating'),
    Type.Literal('unknown'),
    Type.Literal('running'),
    Type.Literal('closed'),
  ]),
});
export const PblWorkspace = Type.Object({
  environmentId: Type.String(),
  revision: Seq,
  epoch: Seq,
  canEdit: Type.Boolean(),
  editReason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  canManageFiles: Type.Boolean(),
  canRun: Type.Boolean(),
  planning: Type.Boolean(),
  stoppedApplicationRunIds: Type.Optional(Type.Array(Type.String())),
  applicationRuntime: Type.Optional(
    Type.Object({
      sourceSequence: Type.String(),
      runId: Type.Optional(Type.String()),
      runState: Type.Optional(commandState),
      blockedBy: Type.Optional(Type.String()),
      launchPaused: Type.Boolean(),
    }),
  ),
  commands: Type.Array(PblCommandResult),
  terminals: Type.Array(PblTerminal),
});

const testResult = Type.Object({
  id: Type.String(),
  status: Type.Union([Type.Literal('passed'), Type.Literal('failed'), Type.Literal('error')]),
  publicFeedback: Type.Optional(Type.String()),
});

// Type the progress and choices consumed across clients. Rich presentation
// details (e.g. the contents of a board) stay in their native document format.
const view = Type.Object({
  id: StudyId,
  revision: Seq,
  title: Type.String(),
  actions: Type.Array(Type.String(), {
    description:
      'Stage actions and available study controls. For begin use canResumeOpening, for repair or retry use repairAction or roleRun.pausedTurn when supplied.',
  }),
  busy: Type.Boolean(),
  reportAvailable: Type.Boolean(),
  state: Type.Object({
    status: Type.String(),
    journey: Type.Optional(Type.String()),
    collected: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Object({
          tests: Type.Union([Type.Null(), testResult]),
        }),
      ),
    ),
    position: Type.Object({
      milestoneIndex: Seq,
      stageIndex: Seq,
      milestoneId: Type.Union([Type.String(), Type.Null()]),
    }),
  }),
  stage: Type.Object({ kind: Type.String() }),
  role: Type.Union([Type.String(), Type.Null()]),
  guided: Type.Optional(
    Type.Object({
      // A read-only rendering of the lesson and the caller's own work. No command
      // accepts this document, an evaluation, or a learner-supplied progress patch.
      project: Type.Record(Type.String(), Type.Unknown()),
      currentTaskId: Type.Optional(Type.String()),
      phase: Type.Optional(Type.String()),
      retryable: Type.Boolean(),
      failureCode: Type.Optional(Type.String()),
    }),
  ),
  files: Type.Optional(Type.Array(Type.String())),
  environmentId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  environment: Type.Optional(
    Type.Union([Type.Object({ state: Type.String(), ready: Type.Boolean() }), Type.Null()]),
  ),
  evaluation: Type.Optional(
    Type.Union([
      Type.Object({
        id: Type.String(),
        purpose: Type.Optional(Type.Literal('compile')),
        state: Type.String(),
        stdout: Type.String(),
        stderr: Type.String(),
      }),
      Type.Null(),
    ]),
  ),
  testedVersion: Type.Optional(
    Type.Union([Type.Literal('current'), Type.Literal('changed'), Type.Literal('unavailable')], {
      description:
        'Only a current result applies to the saved files. A previous result may be shown when those files cannot be checked.',
    }),
  ),
  lastTestResult: Type.Optional(testResult),
  activeTeachingTurn: Type.Optional(turn),
  roleRun: Type.Optional(
    Type.Union([
      Type.Object({ canRetry: Type.Boolean(), pausedTurn: Type.Optional(turn) }),
      Type.Null(),
    ]),
  ),
  needsOpening: Type.Optional(Type.Boolean()),
  canResumeOpening: Type.Optional(Type.Boolean()),
  canReconnectOpening: Type.Optional(Type.Boolean()),
  planApprovalHash: Type.Optional(Type.Union([ContentHash, Type.Null()])),
  repairAction: Type.Optional(
    Type.Object({
      type: Type.Union([Type.Literal('repair'), Type.Literal('retry')]),
      evaluationId: StudyId,
    }),
  ),
  conversation: Type.Optional(Type.Array(entry)),
  conversationHistory: Type.Optional(
    Type.Array(Type.Object({ sessionId: Type.String(), through: Seq, role: Type.String() })),
  ),
  explainBoard: Type.Optional(PblBoard),
  messages: Type.Array(Type.Object({ role: Type.String(), text: Type.String() })),
  decisions: Type.Array(
    Type.Object({
      id: Type.String(),
      prompt: Type.String(),
      responseType: Type.Optional(Type.Union([Type.Literal('choice'), Type.Literal('text')])),
      responseLabel: Type.Optional(Type.String()),
      requiresRationale: Type.Optional(Type.Boolean()),
      rationaleLabel: Type.Optional(Type.String()),
      options: Type.Array(Type.Object({ id: Type.String(), label: Type.String() })),
    }),
  ),
  questions: Type.Array(
    Type.Object({
      q: Type.String(),
      options: Type.Array(Type.String()),
      feedback: Type.Optional(
        Type.Object({
          passed: Type.Boolean(),
          selectedAnswer: Type.Optional(Seq),
          explanation: Type.Optional(Type.String()),
        }),
      ),
    }),
  ),
});
export const PblStudy = Type.Object(
  {
    seq: Seq,
    view,
    workbench: Type.Optional(Type.Union([PblWorkspace, Type.Null()])),
  },
  {
    description:
      'Current progress. Use view.id for commands and view.revision for optimistic concurrency. Observations can change without advancing progress.',
  },
);
export type PblStudy = Static<typeof PblStudy>;
const draftSpeaker = Type.Union([Type.Literal('narration'), Type.Literal('character')]);
export const PblStudyFrame = Type.Union([
  Type.Object({ type: Type.Literal('snapshot'), ...PblStudy.properties }),
  Type.Object({
    type: Type.Literal('observed'),
    draft: Type.Optional(
      Type.Object({
        revision: Seq,
        text: Type.String(),
        speaker: Type.Optional(draftSpeaker),
        previous: Type.Optional(Type.Object({ speaker: draftSpeaker, text: Type.String() })),
      }),
    ),
  }),
]);
export const PblStudyReceipt = Type.Object({
  ...CommandReceipt.properties,
  result: Type.Optional(
    Type.Object({
      stale: Type.Optional(Type.Boolean()),
      alreadyStarted: Type.Optional(Type.Boolean()),
    }),
  ),
});

const progress = { revision: Seq, uiLocale: Type.Optional(Type.String()) };
const text = Type.String({ maxLength: 64_000 });
const expectedTurn = Type.Optional(turn);
const strict = { additionalProperties: false };
const taskId = Type.String({ minLength: 1, maxLength: 1024 });
export const studyBodies = {
  launch: Type.Object(progress, strict),
  message: Type.Object({ ...progress, microtaskId: taskId, text }, strict),
  submit: Type.Object(
    {
      ...progress,
      microtaskId: taskId,
      kind: Type.Union([Type.Literal('text'), Type.Literal('file')]),
      content: Type.String(),
      filename: Type.Optional(Type.String({ maxLength: 1024 })),
      mimeType: Type.Optional(Type.String({ maxLength: 256 })),
      fileAssetId: Type.Optional(Type.String({ minLength: 1 })),
      materialId: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            'An image or PDF in the learner’s library, instead of a file asset or inline image.',
        }),
      ),
      fileUrl: Type.Optional(Type.String()),
    },
    strict,
  ),
  progress: Type.Object(progress, strict),
  begin: Type.Object({ ...progress, resumeOpening: Type.Optional(Type.Literal(true)) }, strict),
  chat: Type.Object(
    {
      ...progress,
      text,
      expectedTurn,
      displayCursor: Type.Optional(Type.Union([cursor, Type.Null()])),
    },
    strict,
  ),
  cancel: Type.Object({ ...progress, expectedTurn }, strict),
  retry: Type.Object({ ...progress, expectedTurn, evaluationId: Type.Optional(StudyId) }, strict),
  save: Type.Object(
    { ...progress, path: Type.String({ minLength: 1 }), text, expectedHash: ContentHash },
    strict,
  ),
  decide: Type.Object(
    {
      ...progress,
      decisionId: Type.String(),
      chosen: Type.String(),
      rationale: Type.Optional(Type.String()),
    },
    strict,
  ),
  quiz: Type.Object({ ...progress, answers: Type.Array(Seq) }, strict),
  repair: Type.Object({ ...progress, evaluationId: StudyId }, strict),
  next: Type.Object({ ...progress, expectedHash: Type.Optional(ContentHash) }, strict),
};

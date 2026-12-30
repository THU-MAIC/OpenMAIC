import { Type, type Static } from 'typebox';
import { CaughtUpFrame, ResyncFrame } from './common';
import { CourseId } from './courses';

export const ClassroomChatId = Type.String({ minLength: 1 });
const closed = { additionalProperties: false };
const question = Type.String({ pattern: '\\S' });
const revision = Type.Integer({
  minimum: 1,
  description: 'One-based conversation sequence. Zero is reserved for the initial read cursor.',
});
const source = {
  seq: revision,
  event: Type.Integer({
    minimum: 0,
    description:
      'Zero-based event index in the original record at seq. Filtering private events leaves gaps.',
  }),
};

export const ClassroomChatPosition = Type.Object(
  {
    ...source,
    offset: Type.Integer({
      minimum: 0,
      description:
        'UTF-16 units displayed within the source fragment, ending on a code point boundary.',
    }),
  },
  closed,
);
export type ClassroomChatPosition = Static<typeof ClassroomChatPosition>;

const position = Type.Union([ClassroomChatPosition, Type.Null()], {
  description:
    'Last displayed position, or null before display starts. Receiving events does not advance it.',
});
const expected = {
  turnSeq: Type.Integer({
    minimum: 1,
    description: 'Sequence that opened this turn. Resuming preserves it.',
  }),
  controlSeq: Type.Integer({
    minimum: 1,
    description:
      'Sequence of the latest control change. Output, heartbeats, publication and progress do not advance it.',
  }),
};

export const ClassroomChatControllerToken = Type.String({
  pattern: '^[A-Za-z0-9_-]{32,128}$',
  writeOnly: true,
  description:
    'Generate a random secret per page (at least 128 bits of entropy). Keep it in memory. Never log or echo it. Page identification requires separate owner and course access checks. For classroom chats the body compared under Idempotency-Key excludes only controllerToken. Changing only this token returns the original receipt without transferring control.',
});
export type ClassroomChatControllerToken = Static<typeof ClassroomChatControllerToken>;

const controllerToken = ClassroomChatControllerToken;
const sceneId = Type.String({ minLength: 1 });
const discussionActionId = Type.String({
  minLength: 1,
  description:
    'A unique discussion action on this scene. The course supplies its topic, prompt and initiator. If the action specifies an initiator, the server rejects the request unless the selected agents include that agent.',
});
export const ClassroomChatSelection = Type.Object(
  {
    sceneId,
    agents: Type.Array(
      Type.Object(
        {
          source: Type.Union([
            Type.Literal('course'),
            Type.Literal('builtin'),
            Type.Literal('own'),
          ]),
          id: Type.String({ minLength: 1 }),
        },
        closed,
      ),
      {
        minItems: 1,
        uniqueItems: true,
        description:
          'The server checks that IDs are unique across sources. The own source refers to the caller’s agents.',
      },
    ),
    language: Type.Optional(Type.String({ minLength: 1 })),
  },
  closed,
);
export type ClassroomChatSelection = Static<typeof ClassroomChatSelection>;

const start = { courseId: CourseId, controllerToken };
const learnerQuestion = { kind: Type.Literal('question'), question };
const discussion = { kind: Type.Literal('discussion'), sceneId, discussionActionId };
export const DEFAULT_CLASSROOM_CHAT_PAGE = 50;
export const CLASSROOM_QUESTION_PREVIEW = 300;
export const ListClassroomChatsQuery = Type.Object({
  courseId: CourseId,
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 200, default: DEFAULT_CLASSROOM_CHAT_PAGE }),
  ),
  cursor: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 256,
      description: 'Opaque nextCursor from the preceding page for this course.',
    }),
  ),
});

const opening = {
  id: ClassroomChatId,
  courseId: CourseId,
  createdAt: Type.Integer({ description: 'Milliseconds since 1970.' }),
};
export const ClassroomChatList = Type.Object(
  {
    chats: Type.Array(
      Type.Union([
        Type.Object(
          {
            ...opening,
            kind: Type.Literal('question'),
            questionPreview: Type.String({
              maxLength: CLASSROOM_QUESTION_PREVIEW,
              description: 'First question, up to 300 Unicode code points.',
            }),
          },
          closed,
        ),
        Type.Object({ ...opening, ...discussion }, closed),
      ]),
    ),
    nextCursor: Type.Optional(Type.String()),
  },
  closed,
);
export type ClassroomChatList = Static<typeof ClassroomChatList>;

export const StartClassroomChatBody = Type.Union([
  Type.Object({ ...start, ...learnerQuestion, selection: ClassroomChatSelection }, closed),
  Type.Object(
    {
      ...start,
      kind: Type.Literal('discussion'),
      selection: Type.Object({ ...ClassroomChatSelection.properties, discussionActionId }, closed),
    },
    closed,
  ),
]);
export type StartClassroomChatBody = Static<typeof StartClassroomChatBody>;
const control = { ...expected, controllerToken };
export const AskClassroomChatBody = Type.Object(
  { ...control, position, question, selection: ClassroomChatSelection },
  closed,
);
export type AskClassroomChatBody = Static<typeof AskClassroomChatBody>;

const publicationSeq = Type.Integer({
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: 2,
  description: 'One-based publication receipt sequence in this chat.',
});
const digest = Type.String({
  pattern: '^sha256:[0-9a-f]{64}$',
  description:
    'Canonical digest of the returned whiteboard. Echo it unchanged when confirming a publication.',
});
const confirmationKind = Type.Union([Type.Literal('displayed'), Type.Literal('prepared')], {
  description:
    'Use displayed only after showing the exact frame. Use prepared only after an explicit manual close on this page and successful restoration of that frame for reopening. A hidden tab or a download alone never qualifies.',
});
export const PublishClassroomWhiteboardBody = Type.Object(
  {
    ...control,
    source: Type.Object(source, closed),
  },
  {
    ...closed,
    description:
      'On RUN_STATE_CONFLICT pause dependent playback. For reason board_base_changed preserve concurrent edits and let the learner stop or ask from the last safe position. Taking control cannot repair the base. For stale_control stop sending commands and refresh the snapshot before any deliberate takeover. For unknown or missing reasons refresh without automatically retrying.',
  },
);
export type PublishClassroomWhiteboardBody = Static<typeof PublishClassroomWhiteboardBody>;

const board = Type.Record(Type.String(), Type.Unknown(), {
  description: 'The OpenMAIC Whiteboard document at this exact revision.',
});
export const ClassroomWhiteboardFrame = Type.Union([
  Type.Object(
    { kind: Type.Literal('base'), whiteboard: Type.Union([board, Type.Null()]), digest },
    closed,
  ),
  Type.Object({ kind: Type.Literal('publication'), whiteboard: board, digest }, closed),
]);
export type ClassroomWhiteboardFrame = Static<typeof ClassroomWhiteboardFrame>;

export const ProgressClassroomChatBody = Type.Object(
  {
    ...control,
    position,
    frame: Type.Optional(Type.Object({ publicationSeq, digest, kind: confirmationKind }, closed)),
  },
  { ...closed, description: 'A playback checkpoint without a control change.' },
);
export type ProgressClassroomChatBody = Static<typeof ProgressClassroomChatBody>;
export const StopClassroomChatBody = Type.Object({ ...control, position }, closed);
export type StopClassroomChatBody = Static<typeof StopClassroomChatBody>;
export const ResumeClassroomChatBody = Type.Object(control, closed);
export type ResumeClassroomChatBody = Static<typeof ResumeClassroomChatBody>;

export const ClassroomChatFragment = Type.Object(
  {
    ...source,
    messageId: Type.String({ minLength: 1 }),
    agentId: Type.String({ minLength: 1, description: 'The agent speaking this fragment.' }),
    text: Type.String(),
  },
  closed,
);
export type ClassroomChatFragment = Static<typeof ClassroomChatFragment>;

const completion = { ...source, teachingAgentFailedOrEmpty: Type.Boolean() };
export const ClassroomChatOutcome = Type.Union(
  [
    Type.Object(
      {
        ...completion,
        kind: Type.Literal('wait'),
        fromAgentId: Type.Optional(Type.String({ minLength: 1 })),
        options: Type.Optional(
          Type.Array(Type.String({ pattern: '\\S', maxLength: 60 }), {
            minItems: 2,
            maxItems: 4,
            uniqueItems: true,
          }),
        ),
      },
      closed,
    ),
    Type.Object(
      {
        ...completion,
        kind: Type.Literal('soft_close'),
        endReason: Type.Optional(
          Type.Union([
            Type.Literal('user_goodbye'),
            Type.Literal('user_done'),
            Type.Literal('back_to_lesson'),
            Type.Literal('lesson_complete'),
          ]),
        ),
      },
      closed,
    ),
    Type.Object({ ...completion, kind: Type.Literal('no_response') }, closed),
    Type.Object({ ...completion, kind: Type.Literal('completed') }, closed),
  ],
  {
    description:
      'Apply once per source after text, audio and required actions finish. Wait invites a reply with optional plain-text suggestions. Start soft close only then. For no_response show a fixed notice. For wait or completed with teachingAgentFailedOrEmpty keep the partial answer and warn the learner. Missing in a snapshot means none, missing in a turn event means no update. Discard on stop, replacement or a new execution. A takeover alone preserves the outcome.',
  },
);
export type ClassroomChatOutcome = Static<typeof ClassroomChatOutcome>;

export const ClassroomChatAction = Type.Union([
  Type.Object(
    {
      ...source,
      kind: Type.Literal('spotlight'),
      sceneId,
      elementId: Type.String({ minLength: 1 }),
      dimOpacity: Type.Optional(Type.Number()),
    },
    closed,
  ),
  Type.Object({ ...source, kind: Type.Literal('whiteboard_base') }, closed),
  Type.Object(
    {
      ...source,
      kind: Type.Literal('whiteboard_panel'),
      effect: Type.Union([Type.Literal('open'), Type.Literal('close')]),
    },
    closed,
  ),
  Type.Object(
    {
      ...source,
      kind: Type.Literal('whiteboard_edit'),
      publication: Type.Optional(
        Type.Object({ publicationSeq, confirmation: Type.Optional(confirmationKind) }, closed),
      ),
    },
    closed,
  ),
]);
export type ClassroomChatAction = Static<typeof ClassroomChatAction>;

const state = {
  outcome: Type.Optional(ClassroomChatOutcome),
  actions: Type.Optional(
    Type.Array(ClassroomChatAction, {
      description:
        'Merge actions and text by original (seq, event), in ascending order. Snapshots replace the current turn. A turn event inserts or updates actions by that same source, even without text. Missing actions mean none in a snapshot and no updates in an event. An edit blocks dependent playback until published and confirmed. Only the controller publishes and confirms. Stopped or superseded turns retain committed edits but cannot confirm them. Spotlight is local at the playhead. Skip past or stale targets, discard on stop, replacement or a new execution, and never publish or confirm it. Panel effects are local. Never replay old visibility changes. To present a pending frame, including after takeover or continuation, open the panel if needed unless the learner explicitly closed it on this page.',
    }),
  ),
  id: ClassroomChatId,
  seq: revision,
  ...expected,
  status: Type.Union([
    Type.Literal('running'),
    Type.Literal('stopped'),
    Type.Literal('interrupted'),
    Type.Literal('generated'),
  ]),
  position,
};

const snapshot = {
  ...state,
  courseId: CourseId,
  fragments: Type.Array(ClassroomChatFragment, {
    description:
      'Current turn through seq. On stop, clip the final fragment at the saved position (null retains no answer text). After resuming an interrupted turn, include prior text only through the resume cutoff, followed by the new execution.',
  }),
};
export const ClassroomChatSnapshot = Type.Union(
  [
    Type.Object({ ...snapshot, ...learnerQuestion }, closed),
    Type.Object({ ...snapshot, ...discussion }, closed),
  ],
  {
    description:
      'On stop or continuation after interruption, omit discarded text, unpublished edits and stale panel actions from the prior execution. Keep committed edits with their actual confirmation state. Only include the current execution’s base. After continuation resolve an inherited unconfirmed publication before using the new base. Without a new base, never reuse a previous one.',
  },
);
export type ClassroomChatSnapshot = Static<typeof ClassroomChatSnapshot>;

const phase = Type.Union([Type.Literal('backlog'), Type.Literal('live')]);
const opened = {
  type: Type.Literal('turn_started'),
  phase,
  id: ClassroomChatId,
  seq: revision,
  ...expected,
};

export const ClassroomChatEvent = Type.Union([
  Type.Object(
    {
      ...opened,
      ...learnerQuestion,
      previousPosition: Type.Union([ClassroomChatPosition, Type.Null()], {
        description:
          'Final display cutoff of the preceding turn. Null on the first question or when no prior answer text was displayed.',
      }),
    },
    closed,
  ),
  Type.Object({ ...opened, ...discussion, previousPosition: Type.Null() }, closed),
  Type.Object(
    {
      ...state,
      type: Type.Literal('turn'),
      phase,
      fragments: Type.Array(ClassroomChatFragment, {
        description:
          'All new text in this change, in playback order. Empty for state-only changes.',
      }),
    },
    closed,
  ),
]);
export type ClassroomChatEvent = Static<typeof ClassroomChatEvent>;

export const ClassroomChatStreamFrame = Type.Union(
  [ClassroomChatEvent, CaughtUpFrame, ResyncFrame],
  {
    description:
      'A caught-up stream can close normally when the turn is no longer running, even if playback is unfinished. Do not reconnect in a loop. A closed stream cannot report later changes on another page. Reconcile with a fresh snapshot as needed. Open a new stream for a new turn or resumed generation. After an unexpected disconnect, check access and resume from the last fully applied cursor only if its playback state is still available. Otherwise fetch a fresh snapshot. Neither a receipt nor end of stream confirms playback.',
  },
);
export type ClassroomChatStreamFrame = Static<typeof ClassroomChatStreamFrame>;

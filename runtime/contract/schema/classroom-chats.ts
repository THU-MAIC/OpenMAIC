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
      'Sequence of the latest control change. Output, heartbeats and progress do not advance it.',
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
export const ProgressClassroomChatBody = Type.Object(
  { ...control, position },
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

const state = {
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
      'Current turn through seq. A stopped turn contains only text through position, with the final fragment clipped at offset. Null on a stopped turn means no answer text.',
  }),
};
export const ClassroomChatSnapshot = Type.Union([
  Type.Object({ ...snapshot, ...learnerQuestion }, closed),
  Type.Object({ ...snapshot, ...discussion }, closed),
]);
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

export const ClassroomChatStreamFrame = Type.Union([
  ClassroomChatEvent,
  CaughtUpFrame,
  ResyncFrame,
]);
export type ClassroomChatStreamFrame = Static<typeof ClassroomChatStreamFrame>;

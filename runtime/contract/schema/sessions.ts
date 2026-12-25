/**
 * The `sessions` resource: an owner's workbench conversations with the agent.
 *
 * A conversation is its ordered event log. The list and the snapshot say what
 * state it is in; the messages, the tool calls and the questions are read from
 * the events. Conversations of project-based learning are not part of it.
 */
import { Type, type Static } from 'typebox';

import { CaughtUpFrame } from './common';

export const SessionId = Type.String({ pattern: '^[A-Za-z0-9_-]{1,128}$' });

export const SessionStatus = Type.Union(
  [
    Type.Literal('queued'),
    Type.Literal('running'),
    Type.Literal('succeeded'),
    Type.Literal('failed'),
    Type.Literal('cancelled'),
  ],
  { description: 'How the latest turn of the agent stands. A message starts another.' },
);
export type SessionStatus = Static<typeof SessionStatus>;

/** How many characters of the prompt a list and a snapshot hold. */
export const SESSION_PROMPT_PREVIEW = 300;

const sessionFields = {
  id: SessionId,
  title: Type.Union([Type.String(), Type.Null()], {
    description: 'null until it has one: show the prompt.',
  }),
  prompt: Type.String({
    description: `What the conversation was started with, cut to ${SESSION_PROMPT_PREVIEW} characters: the text of its first message or, when that had none, the names of its files or else of its elements.`,
  }),
  status: SessionStatus,
  awaitingAnswer: Type.Boolean({
    description: 'The agent asked a question and does nothing until it is answered.',
  }),
  courseId: Type.String({
    description: 'The course it was started with or builds. It may not exist yet, or no longer.',
  }),
  existingCourse: Type.Boolean({
    description:
      'Whether that course existed when the conversation started, as `courseId` of its creation named it. Recorded then and never changed: false for a conversation that made its course itself.',
  }),
  skill: Type.Optional(Type.String({ description: 'The id of the skill it runs with.' })),
  createdAt: Type.Number({ description: 'Milliseconds since 1970.' }),
  activityAt: Type.Number({
    description:
      'The last message, or the last time the agent started, stopped or was asked to stop. Milliseconds since 1970.',
  }),
};

export const SessionListItem = Type.Object({
  ...sessionFields,
  seq: Type.Integer({
    minimum: 0,
    description:
      'The event of the latest change to these fields, as a notification names it; 0 when none was recorded yet. The log may be further on.',
  }),
});
export type SessionListItem = Static<typeof SessionListItem>;

export const SessionList = Type.Object({
  sessions: Type.Array(SessionListItem),
  nextCursor: Type.Optional(
    Type.String({ description: 'Pass it as `cursor` for the next page. Absent on the last one.' }),
  ),
});
export type SessionList = Static<typeof SessionList>;

export const SessionQuestion = Type.Object({
  seq: Type.Integer({ minimum: 1, description: 'The `questionSeq` of an answer.' }),
  question: Type.String({ description: 'Markdown.' }),
  details: Type.Optional(
    Type.String({ description: 'Markdown to read before answering, such as a proposed plan.' }),
  ),
  options: Type.Optional(
    Type.Array(
      Type.Object({
        id: Type.String(),
        label: Type.String(),
        recommended: Type.Optional(Type.Boolean()),
        autoConfirm: Type.Optional(
          Type.Boolean({
            description:
              'On the recommended option: a client may pick it for a person who does not respond. Absent when that person has to act first.',
          }),
        ),
      }),
      {
        description:
          'The choices; a written answer is accepted too. The option `other`, if there is one, only names that written answer and cannot be picked.',
      },
    ),
  ),
  multiSelect: Type.Optional(Type.Boolean({ description: 'Several options may be picked.' })),
});
export type SessionQuestion = Static<typeof SessionQuestion>;

/** Why the latest turn failed. */
export const SessionFailure = Type.Object({
  message: Type.String({ description: 'For whoever looks into it: in English, or a host’s text.' }),
  errorCode: Type.Optional(
    Type.String({ description: 'A code as a refused request has, or a host’s own.' }),
  ),
});
export type SessionFailure = Static<typeof SessionFailure>;

export const SessionSnapshot = Type.Object({
  ...sessionFields,
  seq: Type.Integer({
    minimum: 0,
    description: 'The newest event of the log: follow the events from here.',
  }),
  question: Type.Optional(SessionQuestion),
  error: Type.Optional(SessionFailure),
  cancelRequested: Type.Boolean({ description: 'It was asked to stop and has not yet.' }),
  queueWait: Type.Boolean({
    description:
      'It is queued and every worker is busy. This depends on the other conversations of the deployment, so no event tells when it changes.',
  }),
});
export type SessionSnapshot = Static<typeof SessionSnapshot>;

const MessageText = Type.String({
  maxLength: 100_000,
  description:
    'Surrounding space is dropped. May be blank only beside `materialIds` or `elementRefs`.',
});

const Locale = Type.String({
  minLength: 1,
  maxLength: 35,
  description: 'The language of the interface, such as `en-US`. One OpenMAIC lacks is ignored.',
});

const MaterialIds = Type.Array(Type.String({ pattern: '\\S', maxLength: 200 }), {
  maxItems: 20,
  description: 'Files of the owner’s material library to attach.',
});

const RefId = Type.String({ minLength: 1, maxLength: 64 });
const RefLabel = Type.String({ minLength: 1, maxLength: 120 });

/** A course the message is about. In the events it is recorded in the same shape. */
export const SessionCourseRef = Type.Object({
  kind: Type.Literal('course'),
  stageId: Type.String({ minLength: 1, maxLength: 64, description: 'The course’s id.' }),
  title: Type.String({ minLength: 1, maxLength: 120, description: 'Its name, as shown.' }),
});
export type SessionCourseRef = Static<typeof SessionCourseRef>;

const elementFields = {
  stageId: RefId,
  sceneId: RefId,
  label: RefLabel,
};

/** An element of a course page the message is about. */
export const SessionElementRef = Type.Union([
  Type.Object({
    kind: Type.Literal('slide-element'),
    ...elementFields,
    elementId: RefId,
    elementType: RefId,
    snapshotText: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  }),
  Type.Object({
    kind: Type.Literal('interactive-element'),
    ...elementFields,
    selector: Type.String({ minLength: 1, maxLength: 512 }),
    outerHTML: Type.String({ minLength: 1, maxLength: 2048 }),
    text: Type.String({ maxLength: 200 }),
  }),
]);
export type SessionElementRef = Static<typeof SessionElementRef>;

const CourseRefs = Type.Array(SessionCourseRef, {
  description: 'At most 5 courses. One named twice counts once.',
});

const ELEMENT_REFS = 'At most 10 elements. One named twice counts once.';

export const CreateSessionBody = Type.Object({
  text: MessageText,
  skill: Type.Optional(
    Type.String({
      pattern: '\\S',
      maxLength: 200,
      description: 'The id or name of a skill. Without it, a `/name` in the text selects one.',
    }),
  ),
  courseId: Type.Optional(
    Type.String({
      minLength: 1,
      description: 'Work on this course, one the owner may read, instead of starting a new one.',
    }),
  ),
  materialIds: Type.Optional(MaterialIds),
  courseRefs: Type.Optional(CourseRefs),
  elementRefs: Type.Optional(
    Type.Array(SessionElementRef, { description: `With \`courseId\` only. ${ELEMENT_REFS}` }),
  ),
  locale: Type.Optional(Locale),
});
export type CreateSessionBody = Static<typeof CreateSessionBody>;

export const SendSessionMessageBody = Type.Object({
  text: MessageText,
  materialIds: Type.Optional(MaterialIds),
  courseRefs: Type.Optional(CourseRefs),
  elementRefs: Type.Optional(Type.Array(SessionElementRef, { description: ELEMENT_REFS })),
  locale: Type.Optional(Locale),
});
export type SendSessionMessageBody = Static<typeof SendSessionMessageBody>;

export const AnswerSessionQuestionBody = Type.Object({
  questionSeq: Type.Integer({ minimum: 1, description: 'The seq of the `user_question` event.' }),
  source: Type.Union([
    Type.Literal('option', { description: 'Options were picked.' }),
    Type.Literal('free_text', { description: 'Some or all of the answer was written.' }),
    Type.Literal('auto_confirm', {
      description: 'The client picked the recommended option for a person who did not respond.',
    }),
  ]),
  optionIds: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
      maxItems: 100,
      description: 'The options picked: one, unless the question is `multiSelect`.',
    }),
  ),
  text: Type.Optional(
    Type.String({
      maxLength: 100_000,
      description: 'The written answer, or the written part of one. With `free_text` only.',
    }),
  ),
});
export type AnswerSessionQuestionBody = Static<typeof AnswerSessionQuestionBody>;

export const RenameSessionBody = Type.Object({
  title: Type.Union([Type.String({ maxLength: 120, pattern: '\\S' }), Type.Null()], {
    description:
      'null: no title of its own; clients show the prompt. Surrounding space is dropped.',
  }),
});
export type RenameSessionBody = Static<typeof RenameSessionBody>;

export const DEFAULT_SESSION_PAGE = 50;

export const ListSessionsQuery = Type.Object({
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 200,
      default: DEFAULT_SESSION_PAGE,
      description: 'How many conversations a page holds.',
    }),
  ),
  cursor: Type.Optional(
    Type.String({ description: 'The `nextCursor` of the page before. Opaque.' }),
  ),
});

/** One entry of a conversation's event log. The SSE frame's `id` is its `seq`. */
export const SessionEvent = Type.Object({
  seq: Type.Integer({
    minimum: 1,
    description: 'Rises from event to event. Not every number is sent.',
  }),
  ts: Type.Number({ description: 'Milliseconds since 1970.' }),
  attempt: Type.Integer({ minimum: 0, description: 'The attempt at the turn that wrote it.' }),
  type: Type.String({
    description: [
      'Ignore a type you do not know. These keep the fields named here:',
      '`user_message` `{ text, delivery, materials?, courseRefs?, elementRefs?, locale?, questionAnswer? }`, `delivery` being `steer` into the running turn or `queued` for the next;',
      '`user_question` `{ question, details?, options?, multiSelect? }`;',
      '`message_update` and `message_end` `{ message: { role, content } }`, an update holding the message so far, not a piece of it;',
      '`tool_execution_start` `{ toolCallId, toolName, args }` and `tool_execution_end` `{ toolCallId, toolName, result, isError }`;',
      '`session_updated` `{ status, title, awaitingAnswer, courseId, cancelRequested, deleted }`, all of them each time;',
      '`session_end` `{ status, error?, errorCode? }`;',
      '`stage_link` `{ stageId, title, url }`, a course the agent made or handed back;',
      '`library_changed` `{ change }`, a course or folder was created, moved or renamed;',
      '`media_ready` `{ ref, stageId, status, src?, errorCode? }`.',
      'Every other type is what the agent’s own log holds and may change with any release.',
    ].join(' '),
  }),
  data: Type.Record(Type.String(), Type.Unknown(), {
    description: 'As documented for each `type`. More fields than those may be there.',
  }),
  phase: Type.Union([Type.Literal('backlog'), Type.Literal('live')], {
    description: '`backlog` before the caught_up frame, `live` after it.',
  }),
});
export type SessionEvent = Static<typeof SessionEvent>;

/** What `GET /v1/sessions/{id}/events` sends. No event has the type `caught_up`. */
export const SessionStreamFrame = Type.Union([CaughtUpFrame, SessionEvent]);
export type SessionStreamFrame = Static<typeof SessionStreamFrame>;

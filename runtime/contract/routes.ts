/**
 * Every operation of the Runtime contract: one table that the OpenAPI
 * document, the TypeScript SDK and the runtime's router are all built from.
 *
 * Reads are `GET`s. Every change is a command: its own `POST` with its own
 * body schema, an `Idempotency-Key` header, and the shared
 * {@link CommandReceipt} as its answer. A resource's current state is read with
 * its sequence number, from a snapshot or a list; one whose changes are events
 * of their own (`generations`, `sessions`) has a resumable event stream too. The
 * notification stream says only which resource moved on.
 */
import { Type, type TObject, type TSchema } from 'typebox';

import { pblWorkspaceOperations, pblWorkspaceSchemas } from './pbl-workspace';
import { pblExtrasOperations, pblExtrasSchemas } from './pbl-extras';
import { pblStudyOperations } from './pbl-operations';
import {
  PblScene,
  ProjectReference,
  PblProject,
  PblHistory,
  PblBoard,
  PblFile,
  PblReport,
  PblCommandResult,
  PblTerminal,
  PblWorkspace,
  PblStudy,
  PblStudyFrame,
  PblStudyReceipt,
} from './schema/pbl-studies';
import { Capabilities, CallerPrincipal, Principal } from './schema/capabilities';
import {
  CaughtUpFrame,
  CommandReceipt,
  ErrorBody,
  ResourceRef,
  ResyncFrame,
} from './schema/common';
import {
  ConfirmOutlineBody,
  GenerationAgents,
  GenerationAgentsResult,
  GenerationEvent,
  GenerationFailure,
  GenerationId,
  GenerationInput,
  GenerationList,
  GenerationListItem,
  GenerationMediaState,
  GenerationOutline,
  GenerationSnapshot,
  GenerationState,
  GenerationStreamFrame,
  OutlineReview,
  RetryGenerationBody,
  SceneOutline,
  StartGenerationBody,
} from './schema/generations';
import { ConnectionFile } from './schema/connection';
import {
  CourseId,
  CourseList,
  CourseListItem,
  CourseScene,
  CourseSceneEntry,
  CourseScenes,
  CourseScenesQuery,
  CourseSnapshot,
  CreateCourseBody,
  ListCoursesQuery,
  MoveCourseBody,
  RenameCourseBody,
} from './schema/courses';
import { Folder, FolderId, FolderList, FolderNameBody } from './schema/folders';
import { NotificationFrame, ResourceChanged } from './schema/notifications';
import {
  AnswerSessionQuestionBody,
  CreateSessionBody,
  ListSessionsQuery,
  RenameSessionBody,
  SendSessionMessageBody,
  SessionCourseRef,
  SessionElementRef,
  SessionEvent,
  SessionId,
  SessionList,
  SessionListItem,
  SessionQuestion,
  SessionSnapshot,
  SessionStatus,
  SessionStreamFrame,
} from './schema/sessions';

/**
 * Schemas with a name of their own: OpenAPI components and exported SDK
 * types. A nested schema equal to one of these is written as a reference.
 */
export const namedSchemas = {
  ErrorBody,
  ResourceRef,
  CommandReceipt,
  CaughtUpFrame,
  ResyncFrame,
  Principal,
  CallerPrincipal,
  Capabilities,
  GenerationState,
  GenerationAgents,
  OutlineReview,
  StartGenerationBody,
  GenerationInput,
  SceneOutline,
  GenerationOutline,
  GenerationAgentsResult,
  GenerationFailure,
  GenerationMediaState,
  GenerationSnapshot,
  GenerationListItem,
  GenerationList,
  ConfirmOutlineBody,
  RetryGenerationBody,
  GenerationEvent,
  GenerationStreamFrame,
  CourseListItem,
  CourseList,
  CourseSceneEntry,
  CourseSnapshot,
  CourseScene,
  CourseScenes,
  CreateCourseBody,
  RenameCourseBody,
  MoveCourseBody,
  Folder,
  FolderList,
  FolderNameBody,
  SessionStatus,
  SessionListItem,
  SessionList,
  SessionQuestion,
  SessionSnapshot,
  SessionCourseRef,
  SessionElementRef,
  CreateSessionBody,
  SendSessionMessageBody,
  AnswerSessionQuestionBody,
  RenameSessionBody,
  SessionEvent,
  SessionStreamFrame,
  ResourceChanged,
  NotificationFrame,
  ConnectionFile,
  ...pblExtrasSchemas,
  ...pblWorkspaceSchemas,
  PblScene,
  ProjectReference,
  PblProject,
  PblHistory,
  PblBoard,
  PblFile,
  PblReport,
  PblCommandResult,
  PblTerminal,
  PblWorkspace,
  PblStudy,
  PblStudyFrame,
  PblStudyReceipt,
} satisfies Record<string, TSchema>;

export type OperationResponse =
  | { kind: 'json'; status: 200 | 202; schema: TSchema; description: string }
  | { kind: 'sse'; frame: TSchema; description: string };

export interface OperationDefinition {
  method: 'GET' | 'POST';
  /** With `{name}` placeholders, one per property of {@link params}. */
  path: string;
  tag: string;
  summary: string;
  description?: string;
  params?: TObject;
  query?: TObject;
  body?: TSchema;
  /** A larger {@link body} answers 413 without being read to its end. */
  maxBodyBytes?: number;
  /** A command: requires the `Idempotency-Key` header and answers a receipt. */
  command?: true;
  response: OperationResponse;
  /** Statuses answered with {@link ErrorBody}, besides 401. */
  errors: readonly number[];
}

const GenerationParams = Type.Object({ id: GenerationId });
const CourseParams = Type.Object({ id: CourseId });
const FolderParams = Type.Object({ id: FolderId });
const SessionParams = Type.Object({ id: SessionId });

const AfterSeqQuery = Type.Object({
  afterSeq: Type.Optional(
    Type.Integer({
      minimum: 0,
      description:
        'Send only what comes after this sequence number. A reconnecting EventSource sends `Last-Event-ID` instead, which takes precedence.',
    }),
  ),
});

const NotificationsQuery = Type.Object({
  ...AfterSeqQuery.properties,
  tail: Type.Optional(
    Type.Boolean({
      description:
        'true: skip the backlog and send only what changes from now on. A cursor other than 0 takes precedence, so an EventSource that reconnects with one misses nothing.',
    }),
  ),
});

const START_BODY_BYTES = 64 * 1024;
const SMALL_BODY_BYTES = 64 * 1024;
/** An edited outline, or a message of 100,000 characters, travels in a command. */
const COMMAND_BODY_BYTES = 1024 * 1024;

/**
 * Every command also answers 409 IDEMPOTENCY_KEY_REUSED when its key was
 * accepted for a different command.
 */
const receipt = (description: string) =>
  ({
    kind: 'json',
    status: 202,
    schema: CommandReceipt,
    description,
  }) as const satisfies OperationResponse;

export const operations = {
  ...pblExtrasOperations,
  ...pblStudyOperations,
  ...pblWorkspaceOperations,
  getCapabilities: {
    method: 'GET',
    path: '/v1/capabilities',
    tag: 'runtime',
    summary: 'The runtime version, its enabled features, and who the caller is',
    response: { kind: 'json', status: 200, schema: Capabilities, description: 'Capabilities' },
    errors: [],
  },
  listGenerations: {
    method: 'GET',
    path: '/v1/generations',
    tag: 'generations',
    summary: "The owner's active generations",
    description:
      'Every generation that is not `completed` or `ended`: in progress, waiting for its outline, or paused. A finished one is still read by its id. All of them in one answer, without pages.',
    response: {
      kind: 'json',
      status: 200,
      schema: GenerationList,
      description: 'The active generations',
    },
    errors: [],
  },
  startGeneration: {
    method: 'POST',
    path: '/v1/generations',
    tag: 'generations',
    summary: 'Start generating a course',
    description:
      'The receipt names the new generation. 429 ACTIVE_RUN_LIMIT when the owner already has the configured number of generations in progress or waiting for their outline. 403 when a model or service the generation needs is not authorized. A host may refuse a start with a status and code of its own.',
    body: StartGenerationBody,
    maxBodyBytes: START_BODY_BYTES,
    command: true,
    response: receipt('Accepted; the receipt names the new generation'),
    errors: [400, 403, 409, 413, 429],
  },
  confirmGenerationOutline: {
    method: 'POST',
    path: '/v1/generations/{id}/confirm-outline',
    tag: 'generations',
    summary: 'Confirm the outline the generation waits on, optionally edited',
    description:
      '409 RUN_STATE_CONFLICT when the outline moved past `outlineRevision`. Confirming puts the generation in progress again, so the per-owner limit applies (429 ACTIVE_RUN_LIMIT).',
    params: GenerationParams,
    body: ConfirmOutlineBody,
    maxBodyBytes: COMMAND_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 429],
  },
  holdGenerationOutline: {
    method: 'POST',
    path: '/v1/generations/{id}/hold-outline',
    tag: 'generations',
    summary: 'Hold a countdown outline for review',
    description:
      'The generation then waits for confirm-outline. 409 RUN_STATE_CONFLICT once the outline was confirmed, or for an `auto` generation.',
    params: GenerationParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 404, 409],
  },
  retryGeneration: {
    method: 'POST',
    path: '/v1/generations/{id}/retry',
    tag: 'generations',
    summary: 'Run the failed step of a paused generation again, or one failed image or video',
    params: GenerationParams,
    body: RetryGenerationBody,
    maxBodyBytes: COMMAND_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 429],
  },
  cancelGeneration: {
    method: 'POST',
    path: '/v1/generations/{id}/cancel',
    tag: 'generations',
    summary: 'End a generation that has no course yet',
    description:
      '409 RUN_STATE_CONFLICT once its course exists (deleting the course ends it) or when it completed.',
    params: GenerationParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 404, 409],
  },
  getGenerationSnapshot: {
    method: 'GET',
    path: '/v1/generations/{id}/snapshot',
    tag: 'generations',
    summary: 'The current state of a generation and its sequence number',
    params: GenerationParams,
    response: {
      kind: 'json',
      status: 200,
      schema: GenerationSnapshot,
      description: 'The snapshot',
    },
    errors: [404],
  },
  streamGenerationEvents: {
    method: 'GET',
    path: '/v1/generations/{id}/events',
    tag: 'generations',
    summary: "A generation's ordered events after `afterSeq`, then live",
    description:
      'Server-sent events. Each frame is named by its `type`, and an event frame has `id: <seq>`. The backlog ends with one caught_up frame. A cursor behind compacted events gets a resync frame first. Closing the stream never affects the generation. 429 TOO_MANY_STREAMS, with `Retry-After`, when the owner already holds as many streams as the runtime allows.',
    params: GenerationParams,
    query: AfterSeqQuery,
    response: { kind: 'sse', frame: GenerationStreamFrame, description: 'The event stream' },
    errors: [400, 404, 429],
  },
  listCourses: {
    method: 'GET',
    path: '/v1/courses',
    tag: 'courses',
    summary: 'The courses the owner may read, last changed first, in pages',
    description:
      'The owner’s own courses and those the host adds to its library (`owned: false`). Ordered by `updatedAt`, newest first, then by id. A course changed while a client reads the pages moves to the front, where that client does not see it again. A malformed `cursor` answers 400.',
    query: ListCoursesQuery,
    response: { kind: 'json', status: 200, schema: CourseList, description: 'A page of courses' },
    errors: [400],
  },
  createCourse: {
    method: 'POST',
    path: '/v1/courses',
    tag: 'courses',
    summary: 'Create an empty course',
    description:
      'The receipt names the new course. 403 CREATE_REFUSED when the host refuses it. To generate a course, start a generation instead.',
    body: CreateCourseBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted; the receipt names the new course'),
    errors: [400, 403, 409, 413, 503],
  },
  getCourseSnapshot: {
    method: 'GET',
    path: '/v1/courses/{id}/snapshot',
    tag: 'courses',
    summary: 'The current state of a course and its pages, without their content',
    description:
      'Every course command and read answers 404 alike for a course that does not exist, was deleted, or that the owner may not read.',
    params: CourseParams,
    response: { kind: 'json', status: 200, schema: CourseSnapshot, description: 'The snapshot' },
    errors: [404],
  },
  getCourseScenes: {
    method: 'GET',
    path: '/v1/courses/{id}/scenes',
    tag: 'courses',
    summary: 'The content of some pages of a course',
    description:
      'An answer ends before the page that would take it past 8 MiB and names the pages left out in `remaining`; it always holds at least one of the pages the course has. 413 COURSE_TOO_LARGE for a single page of more than 64 MiB, or for a course of that size stored in an older format, which can only be read whole.',
    params: CourseParams,
    query: CourseScenesQuery,
    response: { kind: 'json', status: 200, schema: CourseScenes, description: 'The pages' },
    errors: [400, 404, 413],
  },
  renameCourse: {
    method: 'POST',
    path: '/v1/courses/{id}/rename',
    tag: 'courses',
    summary: 'Rename a course',
    description:
      '409 COURSE_GENERATING while a generation still writes the course; 409 COURSE_VERSION_UNSUPPORTED for one a newer release wrote.',
    params: CourseParams,
    body: RenameCourseBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 503],
  },
  moveCourse: {
    method: 'POST',
    path: '/v1/courses/{id}/move',
    tag: 'courses',
    summary: 'File a course in a folder, or in none',
    description: '404 FOLDER_NOT_FOUND when the owner has no such folder.',
    params: CourseParams,
    body: MoveCourseBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 503],
  },
  deleteCourse: {
    method: 'POST',
    path: '/v1/courses/{id}/delete',
    tag: 'courses',
    summary: 'Delete a course for good',
    description: 'A generation still writing the course ends. The id is never used again.',
    params: CourseParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503],
  },
  listFolders: {
    method: 'GET',
    path: '/v1/folders',
    tag: 'folders',
    summary: "The owner's course folders",
    description: 'All of them in one answer, without pages.',
    response: { kind: 'json', status: 200, schema: FolderList, description: 'The folders' },
    errors: [],
  },
  createFolder: {
    method: 'POST',
    path: '/v1/folders',
    tag: 'folders',
    summary: 'Create a course folder',
    description:
      'The receipt names the new folder. 409 FOLDER_NAME_DUPLICATE; 409 FOLDER_LIMIT_REACHED when the owner has 50 folders; 400 FOLDER_NAME_EMPTY or FOLDER_NAME_TOO_LONG.',
    body: FolderNameBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted; the receipt names the new folder'),
    errors: [400, 403, 409, 413, 503],
  },
  renameFolder: {
    method: 'POST',
    path: '/v1/folders/{id}/rename',
    tag: 'folders',
    summary: 'Rename a course folder',
    description: 'Refuses a name as creating a folder does.',
    params: FolderParams,
    body: FolderNameBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 503],
  },
  deleteFolder: {
    method: 'POST',
    path: '/v1/folders/{id}/delete',
    tag: 'folders',
    summary: 'Delete a course folder and keep its courses',
    description: 'The courses in it are in no folder afterwards.',
    params: FolderParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503],
  },
  listSessions: {
    method: 'GET',
    path: '/v1/sessions',
    tag: 'sessions',
    summary: "The owner's conversations, last active first, in pages",
    description:
      'Ordered by `activityAt`, newest first, then by id. One that becomes active while a client reads the pages moves to the front, where that client does not see it again. A malformed `cursor` answers 400. Every operation on conversations answers 501 where the agent is not enabled; `sessions` is then not among the features.',
    query: ListSessionsQuery,
    response: {
      kind: 'json',
      status: 200,
      schema: SessionList,
      description: 'A page of conversations',
    },
    errors: [400, 501],
  },
  createSession: {
    method: 'POST',
    path: '/v1/sessions',
    tag: 'sessions',
    summary: 'Start a conversation with its first message',
    description:
      'The receipt names the new conversation, which is queued for the agent. Its first message is always in its log, as the first `user_message` event. 400 UNKNOWN_SKILL; 403 when a model the agent needs is not authorized; 404 COURSE_NOT_FOUND for a course the owner may not read; 404 MATERIAL_NOT_FOUND unless every material is a finished upload of the owner. A host may refuse a message with a 4xx status and a code of its own, and `message` is then for the user. 500 TURN_CHECK_FAILED when the host could not be asked. Nothing was sent in either case, and the key can be used again.',
    body: CreateSessionBody,
    maxBodyBytes: COMMAND_BODY_BYTES,
    command: true,
    response: receipt('Accepted; the receipt names the new conversation'),
    errors: [400, 403, 404, 409, 413, 501, 503],
  },
  getSessionSnapshot: {
    method: 'GET',
    path: '/v1/sessions/{id}/snapshot',
    tag: 'sessions',
    summary: 'The current state of a conversation, without its messages',
    description:
      'It holds the question the agent waits for, in full. The messages are the events. Every read and command answers 404 alike for a conversation that does not exist, was deleted or is another owner’s.',
    params: SessionParams,
    response: { kind: 'json', status: 200, schema: SessionSnapshot, description: 'The snapshot' },
    errors: [404, 501],
  },
  streamSessionEvents: {
    method: 'GET',
    path: '/v1/sessions/{id}/events',
    tag: 'sessions',
    summary: "A conversation's ordered events after `afterSeq`, then live",
    description:
      'Server-sent events. Each frame is named by its `type`, and an event frame has `id: <seq>`. The backlog ends with one caught_up frame. Of consecutive `message_update` events that were written before they are read, only some are sent, the last one always. The stream ends when the conversation is deleted, after a `session_updated` that says so, or is no longer the owner’s. Closing it never affects the conversation. A conversation started with text alone in the web app has that text as the `prompt` of its `session_start` event instead of a `user_message`. 429 TOO_MANY_STREAMS, with `Retry-After`, when the owner already holds as many streams as the runtime allows.',
    params: SessionParams,
    query: AfterSeqQuery,
    response: { kind: 'sse', frame: SessionStreamFrame, description: 'The event stream' },
    errors: [400, 404, 429, 501],
  },
  sendSessionMessage: {
    method: 'POST',
    path: '/v1/sessions/{id}/send',
    tag: 'sessions',
    summary: 'Send a message',
    description:
      'It joins the turn the agent is in, or starts the next. The receipt’s `seq` is that of its `user_message` event. A message with text also answers the question the agent waits for, whatever the question is. Refused as starting a conversation is, by a host too, but for the course and the skill.',
    params: SessionParams,
    body: SendSessionMessageBody,
    maxBodyBytes: COMMAND_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 501, 503],
  },
  answerSessionQuestion: {
    method: 'POST',
    path: '/v1/sessions/{id}/answer',
    tag: 'sessions',
    summary: 'Answer the question the agent waits for',
    description:
      'The answer becomes a message, worded by the server from the labels of the options. The receipt’s `seq` is that of its `user_message` event. Of several answers to one question the first is accepted: 409 QUESTION_CLOSED for the others, and once a message answered it. 400 INVALID_ANSWER when it does not fit the question, such as an option the question does not have. A host may refuse it as any message.',
    params: SessionParams,
    body: AnswerSessionQuestionBody,
    maxBodyBytes: COMMAND_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 501, 503],
  },
  cancelSession: {
    method: 'POST',
    path: '/v1/sessions/{id}/cancel',
    tag: 'sessions',
    summary: 'Stop the agent',
    description:
      'It stops shortly after: a `session_updated` event says when. The conversation stays, and a message starts it again. 409 SESSION_NOT_ACTIVE when it is neither queued nor running.',
    params: SessionParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 501, 503],
  },
  renameSession: {
    method: 'POST',
    path: '/v1/sessions/{id}/rename',
    tag: 'sessions',
    summary: 'Give a conversation a title, or none',
    params: SessionParams,
    body: RenameSessionBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 501, 503],
  },
  deleteSession: {
    method: 'POST',
    path: '/v1/sessions/{id}/delete',
    tag: 'sessions',
    summary: 'Remove a conversation',
    description:
      'It is gone from every list and read at once, and a turn still going stops within seconds. The courses it made stay.',
    params: SessionParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 501, 503],
  },
  streamNotifications: {
    method: 'GET',
    path: '/v1/notifications',
    tag: 'notifications',
    summary: 'Which resources of the owner changed, and their latest sequence numbers',
    description:
      'Server-sent events, one stream per client. It names the owner’s generations, courses, folders and conversations; ignore a type you do not know. Frames carry no resource content: follow a resource’s own events, or read its snapshot, for that. The backlog names every resource that changed after `afterSeq` once, at its latest change, and ends with one caught_up frame. Read your lists after that frame: courses, folders and conversations the owner had before it first opened this stream are not named until they change. A deleted one is named once more; it is gone from the lists. A conversation is named when a field of its list entry changes, not for every event of its log. Courses the host adds to the library are never named. A cursor belongs to one owner; one past the owner’s newest starts from the beginning, with `from: 0` in the caught_up frame. The stream of an anonymous owner whose work was claimed into an account ends, and 403 OWNER_RETIRED answers whoever opens it again as that owner: do not retry it as the same one. 429 TOO_MANY_STREAMS, with `Retry-After`, when the owner already holds as many streams as the runtime allows.',
    query: NotificationsQuery,
    response: { kind: 'sse', frame: NotificationFrame, description: 'The notification stream' },
    errors: [400, 403, 429],
  },
} as const satisfies Record<string, OperationDefinition>;

export type OperationId = keyof typeof operations;

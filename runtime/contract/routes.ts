/**
 * Every operation of the Runtime contract: one table that the OpenAPI
 * document, the TypeScript SDK and the runtime's router are all built from.
 *
 * Reads are `GET`s. Every change is a command: its own `POST` with its own
 * body schema, an `Idempotency-Key` header, and the shared
 * {@link CommandReceipt} as its answer. A `POST` without a key is a call: it asks
 * a service for something, or changes what lies there or what the installation
 * shares, and answers what came of it; repeated, it does so again. An edit of a
 * course has no key either: it sets what it names, and sent again it sets the
 * same. The one other
 * method is `PUT`, which stores its body, raw bytes or JSON, where its path says:
 * sending it again changes nothing, so it needs no key, and the last one sent
 * stands. A
 * resource's current state is read with its sequence number, from a snapshot or
 * a list; one whose changes are events of their own (`generations`, `sessions`)
 * has a resumable event stream too. The notification stream says only which
 * resource moved on.
 */
import { Type, type TObject, type TSchema } from 'typebox';

import { accountOperations, accountSchemas } from './account-operations';
import { pblWorkspaceOperations, pblWorkspaceSchemas } from './pbl-workspace';
import { pblStudyOperations } from './pbl-operations';
import {
  PblScene,
  ProjectReference,
  SampleReference,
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
import {
  ClassroomChatId,
  ClassroomChatPosition,
  ClassroomChatControllerToken,
  ClassroomChatSelection,
  StartClassroomChatBody,
  AskClassroomChatBody,
  ProgressClassroomChatBody,
  StopClassroomChatBody,
  ResumeClassroomChatBody,
  ClassroomChatFragment,
  ClassroomChatSnapshot,
  ClassroomChatEvent,
  ClassroomChatStreamFrame,
} from './schema/classroom-chats';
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
  ListGenerationsQuery,
  OutlineReview,
  RetryGenerationBody,
  SceneOutline,
  StartGenerationBody,
  StartMediaGenerationBody,
} from './schema/generations';
import { ConnectionFile } from './schema/connection';
import {
  CopyCourseBody,
  CourseId,
  CourseIssues,
  CourseList,
  CourseListItem,
  CourseScene,
  CourseSceneEntry,
  CourseScenes,
  CourseScenesQuery,
  CourseProgress,
  LearningPosition,
  PutCourseProgressBody,
  CourseSnapshot,
  CreateCourseBody,
  ListCoursesQuery,
  EditCourseBody,
  EditedCourse,
  MoveCourseBody,
  RenameCourseBody,
} from './schema/courses';
import {
  PutQuizDraftBody,
  PutQuizGradingBody,
  PutQuizSubmissionBody,
  QuizAttempt,
  QuizAttempts,
  QuizResult,
} from './schema/quizzes';
import { Folder, FolderId, FolderList, FolderNameBody } from './schema/folders';
import {
  ListMaterialsQuery,
  MATERIAL_PART_BYTES,
  MaterialFailure,
  MaterialFolder,
  MaterialFolderId,
  MaterialFolderList,
  MaterialId,
  MaterialImage,
  MaterialLimits,
  MaterialList,
  MaterialListItem,
  MaterialPart,
  MaterialProcessing,
  MaterialSnapshot,
  MoveMaterialBody,
  RegisterMaterialBody,
  RenameMaterialBody,
} from './schema/materials';
import { NotificationFrame, ResourceChanged } from './schema/notifications';
import {
  RegisterRenderBody,
  RENDER_PART_BYTES,
  RenderId,
  RenderList,
  RenderSnapshot,
  RenderStatus,
} from './schema/renders';
import {
  ImportId,
  ImportList,
  ImportSnapshot,
  ImportStatus,
  RegisterImportBody,
} from './schema/imports';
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
  SessionFailure,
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
  ClassroomChatPosition,
  ClassroomChatControllerToken,
  ClassroomChatSelection,
  StartClassroomChatBody,
  AskClassroomChatBody,
  ProgressClassroomChatBody,
  StopClassroomChatBody,
  ResumeClassroomChatBody,
  ClassroomChatFragment,
  ClassroomChatSnapshot,
  ClassroomChatEvent,
  ClassroomChatStreamFrame,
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
  StartMediaGenerationBody,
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
  LearningPosition,
  CourseProgress,
  PutCourseProgressBody,
  QuizResult,
  QuizAttempt,
  QuizAttempts,
  PutQuizDraftBody,
  PutQuizSubmissionBody,
  PutQuizGradingBody,
  CreateCourseBody,
  RenameCourseBody,
  EditCourseBody,
  EditedCourse,
  MoveCourseBody,
  CopyCourseBody,
  CourseIssues,
  Folder,
  FolderList,
  FolderNameBody,
  SessionStatus,
  SessionListItem,
  SessionList,
  SessionFailure,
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
  MaterialProcessing,
  MaterialFailure,
  MaterialListItem,
  MaterialLimits,
  MaterialList,
  MaterialPart,
  MaterialImage,
  MaterialSnapshot,
  RegisterMaterialBody,
  RenameMaterialBody,
  MoveMaterialBody,
  MaterialFolder,
  MaterialFolderList,
  RenderStatus,
  RenderSnapshot,
  RenderList,
  RegisterRenderBody,
  ImportStatus,
  ImportSnapshot,
  ImportList,
  RegisterImportBody,
  ResourceChanged,
  NotificationFrame,
  ConnectionFile,
  ...pblWorkspaceSchemas,
  PblScene,
  ProjectReference,
  SampleReference,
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
  ...accountSchemas,
} satisfies Record<string, TSchema>;

export type OperationResponse =
  | { kind: 'json'; status: 200 | 202; schema: TSchema; description: string }
  | { kind: 'sse'; frame: TSchema; description: string }
  /** A file, with the headers of a download. */
  | { kind: 'bytes'; description: string };

export interface OperationDefinition {
  /** The body of a `PUT` without a {@link body} schema is raw bytes. */
  method: 'GET' | 'POST' | 'PUT';
  /** With `{name}` placeholders, one per property of {@link params}. */
  path: string;
  tag: string;
  summary: string;
  description?: string;
  params?: TObject;
  query?: TObject;
  body?: TSchema;
  /** A larger body answers 413 without being read to its end. */
  maxBodyBytes?: number;
  /** A command: requires the `Idempotency-Key` header and answers a receipt. */
  command?: true;
  response: OperationResponse;
  /** Statuses answered with {@link ErrorBody}, besides 401. */
  errors: readonly number[];
}

const ClassroomChatParams = Type.Object({ id: ClassroomChatId });
const GenerationParams = Type.Object({ id: GenerationId });
const CourseParams = Type.Object({ id: CourseId });
const QuizParams = Type.Object({
  id: CourseId,
  sceneId: Type.String({ minLength: 1, description: 'The page of the quiz.' }),
});
const FolderParams = Type.Object({ id: FolderId });
const SessionParams = Type.Object({ id: SessionId });
const MaterialParams = Type.Object({ id: MaterialId });
const MaterialFolderParams = Type.Object({ id: MaterialFolderId });
const RenderParams = Type.Object({ id: RenderId });
const ImportParams = Type.Object({ id: ImportId });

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
/** A page can hold its images and a whole web page: as much as a save of a course may be. */
const COURSE_EDIT_BYTES = 32 * 1024 * 1024;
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
      'Every generation that is not `completed` or `ended`: in progress, waiting for its outline, or paused. A finished one is still read by its id. All of them in one answer, without pages. With `courseId`, the media-only generations of that course instead: they are `completed` from the start, so they are never among the active ones.',
    query: ListGenerationsQuery,
    response: {
      kind: 'json',
      status: 200,
      schema: GenerationList,
      description: 'The active generations',
    },
    errors: [400],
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
  startMediaGeneration: {
    method: 'POST',
    path: '/v1/generations/media',
    tag: 'generations',
    summary: 'Generate images and videos an existing course is still waiting for',
    description:
      'For a course the caller owns; any other answers 404. The requests are taken from the course’s stored outline, and nothing else of the course is generated or changed. The generation is `completed` from the start, as the course is: follow its `media` events, and retry a failed element with `{ media: { elementId } }`. An element another generation of the course already works on, or can retry, is left to that one, and one that is already in the course is left out. The receipt names the new generation, or the existing one when no new one was needed. 409 RUN_STATE_CONFLICT when no element is left to generate or the outline does not ask for one of them. Limits and refusals are those of `POST /v1/generations`; it counts as in progress until its media is settled.',
    body: StartMediaGenerationBody,
    maxBodyBytes: START_BODY_BYTES,
    command: true,
    response: receipt('Accepted; the receipt names the generation'),
    errors: [400, 403, 404, 409, 413, 429, 503],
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
  startClassroomChat: {
    method: 'POST',
    path: '/v1/classroom-chats',
    tag: 'classroom-chats',
    summary: 'Open a classroom chat with a learner question or a course discussion',
    description:
      'The opening page takes control. A discussion starts from the selected course action without a learner message. Receipt, snapshot and event sequences are already one-based. The opening record has seq = turnSeq = controlSeq = 1.',
    body: StartClassroomChatBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 429, 503],
  },
  askClassroomChat: {
    method: 'POST',
    path: '/v1/classroom-chats/{id}/ask',
    tag: 'classroom-chats',
    summary: 'Commit the displayed position and ask the next question atomically',
    params: ClassroomChatParams,
    description:
      'The controlling page can replace a running turn. Another page must first take control unless the turn is interrupted or stopped. Use the saved position for a stopped turn or a replacement by another page. Acceptance opens a new turn under this page with seq = turnSeq = controlSeq.',
    body: AskClassroomChatBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 429, 503],
  },
  progressClassroomChat: {
    method: 'POST',
    path: '/v1/classroom-chats/{id}/progress',
    tag: 'classroom-chats',
    summary: 'Confirm playback on the controlling page',
    description:
      'Requires the current turnSeq and controlSeq and a nondecreasing displayed position. Advances seq only. A stopped turn cannot advance.',
    params: ClassroomChatParams,
    body: ProgressClassroomChatBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 429, 503],
  },
  stopClassroomChat: {
    method: 'POST',
    path: '/v1/classroom-chats/{id}/stop',
    tag: 'classroom-chats',
    summary: 'Stop at the displayed position',
    description:
      'Only the controlling page can stop. Commit the cutoff and advance controlSeq without changing turnSeq.',
    params: ClassroomChatParams,
    body: StopClassroomChatBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 429, 503],
  },
  resumeClassroomChat: {
    method: 'POST',
    path: '/v1/classroom-chats/{id}/resume',
    tag: 'classroom-chats',
    summary: 'Explicitly take control of the current turn',
    description:
      'Advance controlSeq and preserve turnSeq. Running and generated turns retain buffered text. Only an interrupted turn resumes generation from the saved cutoff using the original selection and current course content. A stopped turn cannot resume.',
    params: ClassroomChatParams,
    body: ResumeClassroomChatBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 429, 503],
  },
  getClassroomChatSnapshot: {
    method: 'GET',
    path: '/v1/classroom-chats/{id}/snapshot',
    tag: 'classroom-chats',
    summary: 'Read the current turn at one sequence number',
    description:
      'Reading requires chat ownership and current course read access. It never grants control.',
    params: ClassroomChatParams,
    response: {
      kind: 'json',
      status: 200,
      schema: ClassroomChatSnapshot,
      description: 'The current turn and its playback position',
    },
    errors: [403, 404],
  },
  streamClassroomChatEvents: {
    method: 'GET',
    path: '/v1/classroom-chats/{id}/events',
    tag: 'classroom-chats',
    summary: 'Follow changes strictly after afterSeq without taking control',
    description:
      'Requires chat ownership and current course read access. Start at zero or the last applied sequence. Private records may leave gaps. Apply each frame atomically. On turn_started, trim the preceding turn to previousPosition before opening the new turn. On stopped or a transition from interrupted to running, discard text beyond position. A control change alone preserves buffered text. A null cutoff retains no answer text. On resync read a fresh snapshot. Disconnecting does not stop generation.',
    params: ClassroomChatParams,
    query: AfterSeqQuery,
    response: {
      kind: 'sse',
      frame: ClassroomChatStreamFrame,
      description: 'Ordered changes, caught_up and resync frames',
    },
    errors: [400, 403, 404, 429],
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
  getCourseProgress: {
    method: 'GET',
    path: '/v1/courses/{id}/progress',
    tag: 'courses',
    summary: 'Where the caller left a course',
    description:
      'The caller’s own position, in any course it may read. Every other learner has another one.',
    params: CourseParams,
    response: { kind: 'json', status: 200, schema: CourseProgress, description: 'The position' },
    errors: [404],
  },
  putCourseProgress: {
    method: 'PUT',
    path: '/v1/courses/{id}/progress',
    tag: 'courses',
    summary: 'Save where the caller is in a course',
    description:
      'Takes the place of the position before, whichever device saved it. Not checked against the course, which may be edited at any time. No notification names it.',
    params: CourseParams,
    body: PutCourseProgressBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    response: { kind: 'json', status: 200, schema: CourseProgress, description: 'What was saved' },
    errors: [400, 403, 404, 413, 503],
  },
  listQuizAttempts: {
    method: 'GET',
    path: '/v1/courses/{id}/quizzes',
    tag: 'courses',
    summary: 'The caller’s attempts at the quizzes of a course',
    description:
      'The caller’s own, in any course it may read. Read it again every few seconds while one is `grading`; no notification names it. A grading that was cut off ends as `graded` with `ungraded` questions.',
    params: CourseParams,
    response: { kind: 'json', status: 200, schema: QuizAttempts, description: 'The attempts' },
    errors: [404, 413],
  },
  putQuizDraft: {
    method: 'PUT',
    path: '/v1/courses/{id}/quizzes/{sceneId}/draft',
    tag: 'courses',
    summary: 'Save the answers given so far, or begin an attempt',
    description:
      '409 QUIZ_ATTEMPT_MOVED when the attempt was handed in, or there is a later one than `previous`: read the attempts again.',
    params: QuizParams,
    body: PutQuizDraftBody,
    maxBodyBytes: COMMAND_BODY_BYTES,
    response: { kind: 'json', status: 200, schema: QuizAttempt, description: 'The attempt' },
    errors: [400, 403, 404, 409, 413, 503],
  },
  putQuizSubmission: {
    method: 'PUT',
    path: '/v1/courses/{id}/quizzes/{sceneId}/submission',
    tag: 'courses',
    summary: 'Hand a quiz in',
    description:
      'Every question needs an answer. Choices are graded at once; written answers by the model, meanwhile the attempt is `grading`. Handing in the same attempt again answers how it stands. 409 QUIZ_CHANGED when the course has other questions than were answered: load the page again. 409 QUIZ_ATTEMPT_MOVED as for a draft.',
    params: QuizParams,
    body: PutQuizSubmissionBody,
    maxBodyBytes: COMMAND_BODY_BYTES,
    response: { kind: 'json', status: 200, schema: QuizAttempt, description: 'The attempt' },
    errors: [400, 403, 404, 409, 413, 503],
  },
  putQuizGrading: {
    method: 'PUT',
    path: '/v1/courses/{id}/quizzes/{sceneId}/grading',
    tag: 'courses',
    summary: 'Have the ungraded questions of an attempt graded again',
    description:
      'Results there are stay. Nothing begins while a grading runs or when nothing is ungraded. 409 QUIZ_ATTEMPT_MOVED when it is not the latest attempt or was not handed in.',
    params: QuizParams,
    body: PutQuizGradingBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    response: { kind: 'json', status: 200, schema: QuizAttempt, description: 'The attempt' },
    errors: [400, 403, 404, 409, 413, 503],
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
  editCourse: {
    method: 'POST',
    path: '/v1/courses/{id}/edit',
    tag: 'courses',
    summary: 'Change the pages, the outline or the settings of a course at once',
    description:
      'Applied as a whole or not at all, to the course as it is stored at that moment. Edits of different pages, or of different fields of a page, both stay; of the same field, position or setting the last edit to arrive stands. There is no `Idempotency-Key`: after a lost answer send the edit again. Each page named here is written once and gets the next `seq`, so a page more than one past the `seq` the client knew was changed by someone else too: read it. 409 COURSE_GENERATING while a generation still writes the course; 409 COURSE_VERSION_UNSUPPORTED for one a newer release wrote.',
    params: CourseParams,
    body: EditCourseBody,
    maxBodyBytes: COURSE_EDIT_BYTES,
    response: { kind: 'json', status: 200, schema: EditedCourse, description: 'Applied' },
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
  copyCourse: {
    method: 'POST',
    path: '/v1/courses/{id}/copy',
    tag: 'courses',
    summary: 'Copy a course the owner can read into their library',
    description:
      'The receipt names the new course, which is private and in no folder. It has its own pages, agents and media; conversations, learning progress and materials are not copied. 409 COURSE_COPY_UNSUPPORTED for a course with projects, 409 COURSE_GENERATING, 429 COPY_LIMIT_REACHED, 507 ASSET_QUOTA_EXCEEDED.',
    params: CourseParams,
    body: CopyCourseBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted; the receipt names the new course'),
    errors: [400, 403, 404, 409, 413, 429, 503, 507],
  },
  publishCourse: {
    method: 'POST',
    path: '/v1/courses/{id}/publish',
    tag: 'courses',
    summary: 'Make a course public',
    description:
      'Needs the `course:publish` role: 403 without it. An anonymous owner has to sign in first (401).',
    params: CourseParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503],
  },
  unpublishCourse: {
    method: 'POST',
    path: '/v1/courses/{id}/unpublish',
    tag: 'courses',
    summary: 'Make a course private',
    description: 'Refused as publishing is.',
    params: CourseParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503],
  },
  getCourseIssues: {
    method: 'GET',
    path: '/v1/courses/{id}/issues',
    tag: 'courses',
    summary: 'What is wrong with a course as it is saved',
    params: CourseParams,
    response: { kind: 'json', status: 200, schema: CourseIssues, description: 'The problems' },
    errors: [403, 404, 503],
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
  listMaterials: {
    method: 'GET',
    path: '/v1/materials',
    tag: 'materials',
    summary: 'The files of the owner’s library, newest first, in pages',
    description:
      'Without the uploads that are not complete and the images found in the files. `limits` says what an upload is held to.',
    query: ListMaterialsQuery,
    response: {
      kind: 'json',
      status: 200,
      schema: MaterialList,
      description: 'A page of materials',
    },
    errors: [400],
  },
  registerMaterial: {
    method: 'POST',
    path: '/v1/materials',
    tag: 'materials',
    summary: 'Register a file to upload',
    description:
      'The receipt names the new material, which counts towards the limits from now on. Then send the parts and complete it; its snapshot has the size of a part and the time the upload is given up. 413 INVALID_SIZE for a file larger than its type may be; 415 UNSUPPORTED_TYPE; 429 MATERIAL_QUOTA_EXCEEDED; 404 FOLDER_NOT_FOUND. A host may refuse a file with a 4xx status and a code of its own, and `message` is then for the user. 500 UPLOAD_CHECK_FAILED when the host could not be asked. There is no material in either case, and the key can be used again.',
    body: RegisterMaterialBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted; the receipt names the new material'),
    errors: [400, 403, 404, 409, 413, 415, 429, 503],
  },
  putMaterialPart: {
    method: 'PUT',
    path: '/v1/materials/{id}/parts/{number}',
    tag: 'materials',
    summary: 'Send one part of a file',
    description:
      'In any order. Part `number`, from 1, holds the bytes from `(number - 1) * partBytes`; sent again, it takes the place of the one before. 400 INVALID_PART for a part the file does not have, or that has another size; 507 ASSET_QUOTA_EXCEEDED; 404 once the upload is complete or given up.',
    params: Type.Object({
      id: MaterialId,
      number: Type.String({ pattern: '^[1-9][0-9]{0,5}$' }),
    }),
    maxBodyBytes: MATERIAL_PART_BYTES,
    response: { kind: 'json', status: 200, schema: MaterialPart, description: 'What was stored' },
    errors: [400, 403, 404, 413, 503, 507],
  },
  completeMaterial: {
    method: 'POST',
    path: '/v1/materials/{id}/complete',
    tag: 'materials',
    summary: 'Complete an upload, and process the file',
    description:
      '409 UPLOAD_INCOMPLETE while parts are missing: the snapshot lists those received. 409 CONTENT_MISMATCH when the file does not have the `sha256` it was registered with or does not look like its type: compare the parts and send the wrong ones again. 507 ASSET_QUOTA_EXCEEDED.',
    params: MaterialParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503, 507],
  },
  getMaterialSnapshot: {
    method: 'GET',
    path: '/v1/materials/{id}/snapshot',
    tag: 'materials',
    summary: 'The current state of a material or of its upload',
    description:
      'Every read and command answers 404 alike for a material that does not exist, was deleted or is another owner’s.',
    params: MaterialParams,
    response: { kind: 'json', status: 200, schema: MaterialSnapshot, description: 'The snapshot' },
    errors: [404],
  },
  getMaterialContent: {
    method: 'GET',
    path: '/v1/materials/{id}/content',
    tag: 'materials',
    summary: 'The uploaded file, or an image found in one',
    description:
      'The whole file; there are no ranges. Images, audio and video can be shown in place; anything else is a download of type `application/octet-stream`. 503 CONTENT_UNAVAILABLE when the stored file cannot be read.',
    params: MaterialParams,
    response: { kind: 'bytes', description: 'The file' },
    errors: [404, 503],
  },
  renameMaterial: {
    method: 'POST',
    path: '/v1/materials/{id}/rename',
    tag: 'materials',
    summary: 'Rename a material',
    description: 'This and the commands below answer 409 UPLOAD_INCOMPLETE during an upload.',
    params: MaterialParams,
    body: RenameMaterialBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 503],
  },
  moveMaterial: {
    method: 'POST',
    path: '/v1/materials/{id}/move',
    tag: 'materials',
    summary: 'File a material in a folder, or in none',
    description: '404 FOLDER_NOT_FOUND when the owner has no such material folder.',
    params: MaterialParams,
    body: MoveMaterialBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 503],
  },
  processMaterial: {
    method: 'POST',
    path: '/v1/materials/{id}/process',
    tag: 'materials',
    summary: 'Process a material that was not, or whose processing failed or was stopped',
    description: 'One that was processed stays as it is. 409 ALREADY_PROCESSING.',
    params: MaterialParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503],
  },
  stopMaterialProcessing: {
    method: 'POST',
    path: '/v1/materials/{id}/stop-processing',
    tag: 'materials',
    summary: 'Stop processing a material',
    description:
      '409 NOT_PROCESSING. A generation that waits for the material fails; start it again once the material is processed.',
    params: MaterialParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503],
  },
  deleteMaterial: {
    method: 'POST',
    path: '/v1/materials/{id}/delete',
    tag: 'materials',
    summary: 'Delete a material, or give up its upload',
    description: 'The images found in it go too.',
    params: MaterialParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503],
  },
  listMaterialFolders: {
    method: 'GET',
    path: '/v1/material-folders',
    tag: 'materials',
    summary: 'The folders of the owner’s materials, by name',
    description: 'All of them in one answer, without pages. They are not the course folders.',
    response: {
      kind: 'json',
      status: 200,
      schema: MaterialFolderList,
      description: 'The folders',
    },
    errors: [],
  },
  createMaterialFolder: {
    method: 'POST',
    path: '/v1/material-folders',
    tag: 'materials',
    summary: 'Create a material folder',
    description:
      'The receipt names the new folder. Refuses a name as creating a course folder does.',
    body: FolderNameBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted; the receipt names the new folder'),
    errors: [400, 403, 409, 413, 503],
  },
  renameMaterialFolder: {
    method: 'POST',
    path: '/v1/material-folders/{id}/rename',
    tag: 'materials',
    summary: 'Rename a material folder',
    description: 'Refuses a name as creating a course folder does.',
    params: MaterialFolderParams,
    body: FolderNameBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 413, 503],
  },
  deleteMaterialFolder: {
    method: 'POST',
    path: '/v1/material-folders/{id}/delete',
    tag: 'materials',
    summary: 'Delete a material folder and keep its materials',
    description: 'The materials in it are in no folder afterwards.',
    params: MaterialFolderParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503],
  },
  listRenders: {
    method: 'GET',
    path: '/v1/renders',
    tag: 'renders',
    summary: 'Whether videos can be rendered, and the owner’s video exports',
    description:
      'All of them in one answer, without pages: one is removed 30 minutes after it ended.',
    response: { kind: 'json', status: 200, schema: RenderList, description: 'The exports' },
    errors: [],
  },
  registerRender: {
    method: 'POST',
    path: '/v1/renders',
    tag: 'renders',
    summary: 'Register a video export',
    description:
      'The archive is the project ZIP the classroom compiles. The receipt names the new export; send the parts and complete it. 501 RENDER_UNAVAILABLE where no render service is set up; 413 INVALID_SIZE for an archive that is too large; 429 RENDER_QUEUE_FULL; 429 ACTIVE_RENDER_LIMIT while the owner has as many unfinished exports as it may have. One whose upload is not complete does not stand in the way: it is cancelled to make room.',
    body: RegisterRenderBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted; the receipt names the new export'),
    errors: [400, 403, 409, 413, 429, 501, 503],
  },
  putRenderPart: {
    method: 'PUT',
    path: '/v1/renders/{id}/parts/{number}',
    tag: 'renders',
    summary: 'Send one part of the archive',
    description:
      'In order. Part `number`, from 1, holds the bytes from `(number - 1) * partBytes`. A part already received may be sent again, and changes nothing. 409 UPLOAD_INCOMPLETE while a part before it is missing; 400 INVALID_PART for a part the archive does not have, that has another size, or whose bytes are not those received before; 404 once the upload is complete or given up.',
    params: Type.Object({
      id: RenderId,
      number: Type.String({ pattern: '^[1-9][0-9]{0,5}$' }),
    }),
    maxBodyBytes: RENDER_PART_BYTES,
    response: { kind: 'json', status: 200, schema: RenderSnapshot, description: 'The export' },
    errors: [400, 403, 404, 409, 413, 503],
  },
  completeRender: {
    method: 'POST',
    path: '/v1/renders/{id}/complete',
    tag: 'renders',
    summary: 'Complete the upload, and queue the export',
    description: '409 UPLOAD_INCOMPLETE while parts are missing. 404 once it was given up.',
    params: RenderParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503],
  },
  cancelRender: {
    method: 'POST',
    path: '/v1/renders/{id}/cancel',
    tag: 'renders',
    summary: 'Cancel an export, or give up its upload',
    description: 'One that has ended stays as it is.',
    params: RenderParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503],
  },
  getRenderSnapshot: {
    method: 'GET',
    path: '/v1/renders/{id}/snapshot',
    tag: 'renders',
    summary: 'The current state of a video export',
    description:
      'Every read and command answers 404 alike for an export that does not exist, has expired or is another owner’s.',
    params: RenderParams,
    response: { kind: 'json', status: 200, schema: RenderSnapshot, description: 'The snapshot' },
    errors: [404],
  },
  getRenderContent: {
    method: 'GET',
    path: '/v1/renders/{id}/content',
    tag: 'renders',
    summary: 'The rendered video',
    description:
      'The whole MP4 as a download; there are no ranges. 404 unless the export has succeeded.',
    params: RenderParams,
    response: { kind: 'bytes', description: 'The video' },
    errors: [404],
  },
  listImports: {
    method: 'GET',
    path: '/v1/imports',
    tag: 'imports',
    summary: 'The owner’s course imports',
    description:
      'All of them in one answer, without pages: one is removed 30 minutes after it ended. Its course stays.',
    response: { kind: 'json', status: 200, schema: ImportList, description: 'The imports' },
    errors: [],
  },
  registerImport: {
    method: 'POST',
    path: '/v1/imports',
    tag: 'imports',
    summary: 'Register a course package to import',
    description:
      'The package is what a course is exported as (`.maic.zip`). The receipt names the new import; send the parts and complete it. 413 INVALID_SIZE for a package over 1 GiB; 404 FOLDER_NOT_FOUND when the owner has no such folder; 501 STORAGE_UNSUPPORTED where the host’s own file storage cannot hold a package; 429 IMPORT_QUEUE_FULL; 429 ACTIVE_IMPORT_LIMIT while the owner has three unfinished imports. One whose upload is not complete does not stand in the way: it is cancelled to make room. A host may refuse a package with a 4xx status and a code of its own, and `message` is then for the user. 500 UPLOAD_CHECK_FAILED when the host could not be asked. There is no import in either case, and the key can be used again.',
    body: RegisterImportBody,
    maxBodyBytes: SMALL_BODY_BYTES,
    command: true,
    response: receipt('Accepted; the receipt names the new import'),
    errors: [400, 403, 404, 409, 413, 429, 503],
  },
  putImportPart: {
    method: 'PUT',
    path: '/v1/imports/{id}/parts/{number}',
    tag: 'imports',
    summary: 'Send one part of the package',
    description:
      'In order. Part `number`, from 1, holds the bytes from `(number - 1) * partBytes`. A part already received may be sent again, and changes nothing. 409 UPLOAD_INCOMPLETE while a part before it is missing; 400 INVALID_PART for a part the package does not have, that has another size, or whose bytes are not those received before; 404 once the upload is complete or given up.',
    params: Type.Object({
      id: ImportId,
      number: Type.String({ pattern: '^[1-9][0-9]{0,5}$' }),
    }),
    maxBodyBytes: RENDER_PART_BYTES,
    response: { kind: 'json', status: 200, schema: ImportSnapshot, description: 'The import' },
    errors: [400, 403, 404, 409, 413, 503],
  },
  completeImport: {
    method: 'POST',
    path: '/v1/imports/{id}/complete',
    tag: 'imports',
    summary: 'Complete the upload, and start the import',
    description:
      '409 UPLOAD_INCOMPLETE while parts are missing. 404 once it was given up. The package is read in the background: the snapshot says when the course is there, or why there is none.',
    params: ImportParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503],
  },
  cancelImport: {
    method: 'POST',
    path: '/v1/imports/{id}/cancel',
    tag: 'imports',
    summary: 'Cancel an import, or give up its upload',
    description: 'There will be no course. One that has ended stays as it is.',
    params: ImportParams,
    command: true,
    response: receipt('Accepted'),
    errors: [400, 403, 404, 409, 503],
  },
  getImportSnapshot: {
    method: 'GET',
    path: '/v1/imports/{id}/snapshot',
    tag: 'imports',
    summary: 'The current state of a course import',
    description:
      'Every read and command answers 404 alike for an import that does not exist, has expired or is another owner’s.',
    params: ImportParams,
    response: { kind: 'json', status: 200, schema: ImportSnapshot, description: 'The snapshot' },
    errors: [404],
  },
  streamNotifications: {
    method: 'GET',
    path: '/v1/notifications',
    tag: 'notifications',
    summary: 'Which resources of the owner changed, and their latest sequence numbers',
    description:
      'Server-sent events, one stream per client. It names the owner’s generations, courses, folders, conversations, materials, material folders, profile, preferences, agents, skills, model settings, video exports and course imports; ignore a type you do not know. Frames carry no resource content: follow a resource’s own events, or read its snapshot, for that. The backlog names every resource that changed after `afterSeq` once, at its latest change, and ends with one caught_up frame. Read your lists after that frame: what the owner had, other than generations, before it first opened this stream is not named until it changes. A deleted one is named once more; it is gone from the lists. A conversation is named when a field of its list entry changes, not for every event of its log. Courses the host adds to the library are never named. A cursor belongs to one owner; one past the owner’s newest starts from the beginning, with `from: 0` in the caught_up frame. The stream of an anonymous owner whose work was claimed into an account ends, and 403 OWNER_RETIRED answers whoever opens it again as that owner: do not retry it as the same one. 429 TOO_MANY_STREAMS, with `Retry-After`, when the owner already holds as many streams as the runtime allows.',
    query: NotificationsQuery,
    response: { kind: 'sse', frame: NotificationFrame, description: 'The notification stream' },
    errors: [400, 403, 429],
  },
  ...accountOperations,
} as const satisfies Record<string, OperationDefinition>;

export type OperationId = keyof typeof operations;

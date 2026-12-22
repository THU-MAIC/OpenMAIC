/**
 * Every operation of the Runtime contract: one table that the OpenAPI
 * document, the TypeScript SDK and the runtime's router are all built from.
 *
 * Reads are `GET`s. Every change is a command: its own `POST` with its own
 * body schema, an `Idempotency-Key` header, and the shared
 * {@link CommandReceipt} as its answer. Each resource has a snapshot (current
 * state plus its sequence number) and a resumable event stream; the
 * notification stream says only which resource moved on.
 */
import { Type, type TObject, type TSchema } from 'typebox';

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
import { NotificationFrame, ResourceChanged } from './schema/notifications';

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
  ResourceChanged,
  NotificationFrame,
  ConnectionFile,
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

const AfterSeqQuery = Type.Object({
  afterSeq: Type.Optional(
    Type.Integer({
      minimum: 0,
      description:
        'Send only what comes after this sequence number. A reconnecting EventSource sends `Last-Event-ID` instead, which takes precedence.',
    }),
  ),
});

const START_BODY_BYTES = 64 * 1024;
/** An edited outline travels in a command. */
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
  streamNotifications: {
    method: 'GET',
    path: '/v1/notifications',
    tag: 'notifications',
    summary: 'Which resources of the owner changed, and their latest sequence numbers',
    description:
      'Server-sent events, one stream per client. Frames carry no resource content: follow a resource’s own events, or read its snapshot, for that. The backlog names every resource that changed after `afterSeq` once, at its latest change, and ends with one caught_up frame. A cursor belongs to one owner; one past the owner’s newest starts from the beginning, with `from: 0` in the caught_up frame. 429 TOO_MANY_STREAMS, with `Retry-After`, when the owner already holds as many streams as the runtime allows.',
    query: AfterSeqQuery,
    response: { kind: 'sse', frame: NotificationFrame, description: 'The notification stream' },
    errors: [400, 429],
  },
} as const satisfies Record<string, OperationDefinition>;

export type OperationId = keyof typeof operations;

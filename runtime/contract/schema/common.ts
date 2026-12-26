/**
 * Shapes every resource of the Runtime contract shares: errors, resource
 * references, sequence numbers and the command receipt.
 */
import { Type, type Static } from 'typebox';

import { ERROR_CODES } from './error-codes';

/** The resource kinds the contract names. */
export const ResourceType = Type.Union(
  [
    Type.Literal('generation'),
    Type.Literal('course'),
    Type.Literal('folder'),
    Type.Literal('session'),
    Type.Literal('material'),
    Type.Literal('material-folder'),
    Type.Literal('render'),
    Type.Literal('import'),
    Type.Literal('export'),
    Type.Literal('pbl_study'),
    Type.Literal('classroom_chat'),
    Type.Literal('profile'),
    Type.Literal('preferences'),
    Type.Literal('model-settings'),
    Type.Literal('skill'),
    Type.Literal('agent'),
  ],
  { description: 'The kind of resource a reference or notification names.' },
);
export type ResourceType = Static<typeof ResourceType>;

export const ResourceRef = Type.Object(
  {
    type: ResourceType,
    // As long as the longest id of any resource (see `CourseId`).
    id: Type.String({ minLength: 1 }),
  },
  { description: 'Which resource: its kind and id.' },
);
export type ResourceRef = Static<typeof ResourceRef>;

/**
 * A version of one resource: each accepted change increases it. For a resource
 * with an event stream it is a position in that ordered log; 0 is before the
 * first event.
 */
export const Seq = Type.Integer({ minimum: 0 });
export type Seq = Static<typeof Seq>;

/**
 * The `Idempotency-Key` request header of every command. The same pattern and
 * length as the existing generation-run `commandId`, so a key a client already
 * sends keeps working.
 */
export const IdempotencyKey = Type.String({
  pattern: '^[A-Za-z0-9_.:-]{1,128}$',
  description:
    'Chosen by the client, unique per intended action among all of the owner’s commands on this kind of resource. A command repeated with the same key is accepted only once and answers the original receipt; the key with another resource, action or body answers 409 IDEMPOTENCY_KEY_REUSED. A refused command does not use its key up.',
});
export type IdempotencyKey = Static<typeof IdempotencyKey>;

export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

/** What every command answers, whatever the resource and action. */
export const CommandReceipt = Type.Object(
  {
    idempotencyKey: IdempotencyKey,
    duplicate: Type.Boolean({
      description:
        'True when this key was already accepted: nothing was applied again, and the receipt is the original one.',
    }),
    resource: ResourceRef,
    seq: Type.Integer({
      minimum: 0,
      description:
        "The resource's sequence number right after the command was applied. Read the snapshot or follow the events from here.",
    }),
    state: Type.Optional(
      Type.String({
        description:
          "The resource's state right after the command was applied, as its snapshot names it. It may have moved on since.",
      }),
    ),
  },
  { description: 'The receipt of an accepted command.' },
);
export type CommandReceipt = Static<typeof CommandReceipt>;

export const ErrorBody = Type.Object(
  {
    error: Type.Object({
      code: Type.String({
        description: `Stable and machine-readable; choose what to tell the user by it. The runtime's own codes: ${Object.keys(ERROR_CODES).join(', ')}. A host may answer codes of its own.`,
      }),
      reason: Type.Optional(
        Type.String({
          description: 'Machine-readable detail, for example the cause of a file conflict.',
        }),
      ),
      message: Type.String({ description: 'English, for diagnosis; never parse it.' }),
      messageKey: Type.Optional(
        Type.String({ description: 'Translation key of a recovery message.' }),
      ),
    }),
  },
  { description: 'Every non-2xx answer.' },
);
export type ErrorBody = Static<typeof ErrorBody>;

/** SSE control frame: the backlog after the cursor has been sent; live events follow. */
export const CaughtUpFrame = Type.Object(
  {
    type: Type.Literal('caught_up'),
    from: Seq,
    seq: Seq,
  },
  { description: 'Sent once per connection, after the backlog after `afterSeq`.' },
);
export type CaughtUpFrame = Static<typeof CaughtUpFrame>;

/** SSE control frame: events after the cursor are gone; reload the snapshot, then follow on. */
export const ResyncFrame = Type.Object(
  {
    type: Type.Literal('resync'),
    reason: Type.Union([Type.Literal('compacted')]),
    from: Seq,
    oldestSeq: Seq,
    snapshot: Type.Optional(
      Type.String({ description: 'The path of the snapshot to read, on this runtime.' }),
    ),
  },
  {
    description:
      'The events right after `from` were compacted away. Read the snapshot; the stream continues with the oldest event it keeps.',
  },
);
export type ResyncFrame = Static<typeof ResyncFrame>;

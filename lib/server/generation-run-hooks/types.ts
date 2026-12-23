/**
 * Host hooks for server-side generation work: course generation runs, the
 * background extraction of uploaded materials, and the messages that put the
 * agent of the workbench to work.
 *
 * Five points where a host adds behavior around generation without forking
 * the run engine, for example to meter usage, enforce a quota or keep an
 * audit trail:
 *
 * - {@link GenerationRunHooks.authorizeStart}: admit or refuse a run before it
 *   exists, and attach attributes to it.
 * - {@link GenerationRunHooks.authorizeSessionTurn}: admit or refuse a message
 *   to the agent before it is posted, and attach attributes to it.
 * - {@link GenerationRunHooks.wrapExecution}: run every claimed execution inside
 *   the host's own context (an `AsyncLocalStorage` scope, a tracing span).
 * - {@link GenerationRunHooks.classifyFailure}: say what a host error thrown
 *   inside that context means for the run.
 * - {@link GenerationRunHooks.onRunEvent}: be told, after the fact, how a run
 *   progressed.
 *
 * Registered once, at server bootstrap, from `instrumentation.ts`
 * `register()` (see `./registry.ts`). With nothing registered, generation
 * behaves exactly as it did before the hooks existed.
 */
import type { Queryable } from '@openmaic/storage/document/pg';

import type { GenerationRunInput } from '@/lib/server/generation/run/types';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

/**
 * String key/value pairs a host attaches to a run when it admits it. Stored
 * on the run row (never shown to the run's owner) and handed back to every
 * hook about that run, in every process that executes it.
 */
export type GenerationRunAttributes = Readonly<Record<string, string>>;

/**
 * The route a run was started from. The Runtime's `POST /v1/generations` starts
 * the same run as `POST /api/generation-runs` and is reported as that one.
 */
export type GenerationStartOrigin = 'generation-runs' | 'generate-classroom';

/** What {@link GenerationRunHooks.authorizeStart} is given. */
export interface GenerationStartContext {
  /** The id the run will have if the start is admitted. */
  readonly runId: string;
  /** The principal the request resolved to. */
  readonly principal: OwnerPrincipal;
  /** The owner the run is created under (`principal.ownerId`). */
  readonly ownerId: string;
  /** The validated run input. */
  readonly input: Readonly<GenerationRunInput>;
  /**
   * The start request, for its headers. Its body was already read. For a start
   * through the Runtime it carries that request's headers, without the
   * credential and principal headers the Runtime authenticated it by.
   */
  readonly request: Request;
  readonly origin: GenerationStartOrigin;
  /**
   * The transaction that creates the run. Statements on it commit or roll
   * back with the run; the owner's starts are serialized on it.
   */
  readonly tx: Queryable;
}

/** The answer of {@link GenerationRunHooks.authorizeStart}. */
export type GenerationStartDecision =
  | {
      readonly allow: true;
      /** Kept on the run (at most 8 KiB as JSON). */
      readonly attributes?: GenerationRunAttributes;
    }
  | {
      readonly allow: false;
      /** The HTTP status of the refusal, 400-599. */
      readonly status: number;
      /** The `errorCode` of the error body: upper-case letters, digits and `_`. */
      readonly code: string;
      /** The `error` of the error body, shown to the client. */
      readonly message: string;
      /** Added to the refusal (a `Retry-After`, say). */
      readonly headers?: HeadersInit;
    };

/**
 * What {@link GenerationRunHooks.authorizeSessionTurn} is given. It holds
 * nothing the owner wrote.
 */
export interface SessionTurnContext {
  /** `create`: a new conversation with its first message; `answer`: to a question of the agent. */
  readonly action: 'create' | 'send' | 'answer';
  /** The principal the request resolved to. */
  readonly principal: OwnerPrincipal;
  /** The owner of the conversation (`principal.ownerId`). */
  readonly ownerId: string;
  /** The conversation; none yet for a `create`. */
  readonly sessionId?: string;
  /** For a `create`: the existing course it is about, if any. */
  readonly courseId?: string;
  /**
   * The agent is working, and the message joins that run instead of starting
   * the next one. If the run ends before the message is posted, the host is
   * asked again with `false`.
   */
  readonly running: boolean;
  /** The request's headers, without `authorization`, `cookie` and the Runtime's credentials. */
  readonly headers: Headers;
}

/** The answer of {@link GenerationRunHooks.authorizeSessionTurn}. */
export type SessionTurnDecision =
  | {
      readonly allow: true;
      /** Kept with the message (at most 8 KiB as JSON), and never sent to a client. */
      readonly attributes?: GenerationRunAttributes;
    }
  | {
      readonly allow: false;
      /** The HTTP status of the refusal: 400-499, but not 401. */
      readonly status: number;
      /** The code of the error body, one of the host's own: upper-case letters, digits and `_`. */
      readonly code: string;
      /**
       * Shown to the owner as plain text, on one line. More than 300
       * characters are cut.
       */
      readonly message: string;
      /** Added to the refusal (a `Retry-After`, say). */
      readonly headers?: HeadersInit;
    };

/**
 * One claimed execution, as {@link GenerationRunHooks.wrapExecution} is told
 * about it. Discriminated by `kind`.
 */
export type GenerationExecutionContext =
  | {
      readonly kind: 'generation-run';
      readonly runId: string;
      /** The owner the run was started by, as stored on the run. */
      readonly ownerId: string;
      /**
       * The owner the run works for now: `ownerId`, or the account it was
       * claimed into since. Usage belongs to this owner.
       */
      readonly currentOwnerId: string;
      /** The run's course, when it exists at the time of the claim. */
      readonly stageId?: string;
      /** What `authorizeStart` attached to the run; empty when nothing was. */
      readonly attributes: GenerationRunAttributes;
      /** The previous holder's lease went stale (a crash or a restart). */
      readonly takeover: boolean;
    }
  | {
      readonly kind: 'material-extraction';
      readonly materialId: string;
      /**
       * Where the material was uploaded: for a course (`home`, the home page
       * and the materials API) or into the knowledge base (`library`, which
       * includes what the agent saved there). `session` is a file attached to
       * a conversation before those were kept in the knowledge base.
       */
      readonly origin: 'home' | 'library' | 'session';
      /** The owner of the material (a claim moves materials with it). */
      readonly ownerId: string;
      readonly currentOwnerId: string;
    };

/** What {@link GenerationRunHooks.classifyFailure} answers for a host error. */
export interface GenerationFailureClassification {
  /** The stable code the failure is reported with (`step_failed`, the paused run's error). */
  readonly errorCode: string;
  /**
   * Whether an automatic retry is worthwhile. `false` skips the step's
   * remaining retries (the provider SDK's own retries included) and model
   * fallback, and pauses the run at the step;
   * the owner's Retry resumes it as for any other failure.
   */
  readonly retryable: boolean;
  /** An HTTP status to report with the failure. */
  readonly statusCode?: number;
}

interface GenerationRunEventBase {
  readonly runId: string;
  /** The owner the run was started by, as stored on the run. */
  readonly ownerId: string;
  /**
   * The owner the run works for when the event is reported: `ownerId`, or
   * the account it was claimed into since (resolved as for `wrapExecution`).
   * Attribute usage to this owner.
   */
  readonly currentOwnerId: string;
  readonly attributes: GenerationRunAttributes;
}

/** A notification before its current owner is resolved. */
export type UnresolvedGenerationRunHookEvent = GenerationRunHookEvent extends infer E
  ? E extends GenerationRunHookEvent
    ? Omit<E, 'currentOwnerId'>
    : never
  : never;

/** What {@link GenerationRunHooks.onRunEvent} is told. */
export type GenerationRunHookEvent = GenerationRunEventBase &
  (
    | { readonly type: 'started' }
    | { readonly type: 'outline-ready'; readonly scenesTotal: number }
    | {
        readonly type: 'scene-appended';
        readonly stageId: string;
        readonly sceneIndex: number;
        readonly sceneId: string;
        readonly scenesCompleted: number;
        readonly scenesTotal: number;
      }
    | { readonly type: 'paused'; readonly step: string | null; readonly errorCode?: string }
    | { readonly type: 'completed'; readonly stageId: string }
    | { readonly type: 'ended'; readonly stageId: string | null }
  );

/** The hooks {@link configureGenerationRunHooks} registers. Every hook is optional. */
export interface GenerationRunHooks {
  /** Short label for logs and boot errors. */
  readonly name: string;
  /**
   * May this start create a run? It runs while the owner's starts are
   * serialized on `tx`: keep it fast, and do no network I/O in it. Called once per start on
   * `POST /api/generation-runs` and `POST /api/generate-classroom`, after
   * every built-in check (the body, the required models, the materials and
   * agents, the owner's run limits), inside the transaction that creates the
   * run, before its row is written. A refusal answers the request with the
   * refusal's status, code and message, and no run is created; a throw is a
   * `500`.
   */
  readonly authorizeStart?: (context: GenerationStartContext) => Promise<GenerationStartDecision>;
  /**
   * May the owner send this message to the agent? Called for every message:
   * one that starts a conversation, one sent to it, and an answer to a
   * question. Stopping, renaming and deleting are not asked about.
   *
   * It is asked before the transaction that posts the message, so it may use
   * the network, and the message can still be refused after an `allow`. Do not
   * charge or reserve here: a message is asked about again when the run it was
   * to join ended meanwhile, and two requests at once with one
   * `Idempotency-Key` both ask. One repeated after it was accepted does not.
   *
   * After a refusal nothing was posted, a question is still open and the
   * `Idempotency-Key` is free. A throw, a malformed answer or none within 5
   * seconds is a `500` with the same effect.
   */
  readonly authorizeSessionTurn?: (context: SessionTurnContext) => Promise<SessionTurnDecision>;
  /**
   * Runs one claimed execution: of a run (every claim: the first, a
   * takeover after a lease went stale, the claim after a Retry or an outline
   * confirmation, one for a paused or completed run's media) or of a
   * material's background extraction. Must call `execute` once and answer
   * what it answers. A throw before `execute` refuses the execution: the
   * run pauses at its step (its pending media fails, for a media-only
   * execution) with the classified failure, or the extraction fails.
   */
  readonly wrapExecution?: <T>(
    context: GenerationExecutionContext,
    execute: () => Promise<T>,
  ) => Promise<T>;
  /**
   * What a failure means, consulted before the built-in retry and failure
   * code decisions of a step, a media item and a material extraction.
   * Answer `undefined` for an error that is not the host's. Must not throw.
   */
  readonly classifyFailure?: (error: unknown) => GenerationFailureClassification | undefined;
  /**
   * Told after a run's transition committed, in commit order within a
   * process. Best effort and at most once: a process that stops between the
   * commit and the call does not repeat it, so the run's own event log is the
   * record and billing must not rely on these calls. The current owner is
   * looked up for a bounded time, and a process holds a bounded number of
   * notifications (a new one is dropped when full; see `./runtime.ts`). Not
   * awaited by the run; a throw or a rejection is logged and ignored.
   */
  readonly onRunEvent?: (event: GenerationRunHookEvent) => void | Promise<void>;
}

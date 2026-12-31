/**
 * Host hooks for server-side generation work: course generation runs, the
 * background extraction of uploaded materials, workbench messages and project
 * teaching.
 *
 * Points where a host adds behavior around generation without forking
 * the run engine, for example to meter usage, enforce a quota or keep an
 * audit trail:
 *
 * - {@link GenerationRunHooks.authorizeStart}: admit or refuse a run before it
 *   exists and before its owner puts it to work again, attach attributes to it
 *   and say how many courses that owner may have in progress.
 * - {@link GenerationRunHooks.authorizeSessionTurn}: admit or refuse a message
 *   to the agent before it is posted, and attach attributes to it.
 * - {@link GenerationRunHooks.authorizePblTeaching}: admit or refuse new
 *   teaching work in a guided project or role-play.
 * - {@link GenerationRunHooks.authorizeUpload}: admit or refuse a file before
 *   it is uploaded, and attach attributes to it.
 * - {@link GenerationRunHooks.authorizeExport}: admit or refuse the export of a
 *   course to a file before it is queued.
 * - {@link GenerationRunHooks.authorizeMaterial}: admit or refuse an uploaded
 *   file, and then the text found in it, before anything uses them.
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
import type { StartExportBody } from '@/runtime/contract/schema/exports';
import type { GenerationRunInput } from '@/lib/server/generation/run/types';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

/**
 * String key/value pairs a host attaches to a run when it admits it. Stored
 * on the run row (never shown to the run's owner) and handed back to every
 * hook about that run, in every process that executes it.
 */
export type GenerationRunAttributes = Readonly<Record<string, string>>;

/**
 * The Runtime starts all runs, including headless and media-only generations.
 */
export type GenerationStartOrigin = 'generation-runs';

/** What {@link GenerationRunHooks.authorizeStart} is given. */
export interface GenerationStartContext {
  /**
   * What the owner asked for: a new run (`start`), to go on with a confirmed
   * outline (`confirm-outline`), or to do again what failed (`retry`). An
   * outline that confirms itself and a run that goes on after a restart are
   * not asked about.
   */
  readonly action: 'start' | 'confirm-outline' | 'retry';
  /** The run; for a `start`, the id it will have if it is created. */
  readonly runId: string;
  /** For a `retry` of one image or video only: which. Nothing else of the run is done again. */
  readonly media?: { readonly elementId: string };
  /** What was attached to the run before; none for a `start`. */
  readonly attributes?: GenerationRunAttributes;
  /** The principal the request resolved to. */
  readonly principal: OwnerPrincipal;
  /** The owner of the run (`principal.ownerId`). */
  readonly ownerId: string;
  /**
   * The validated run input; after the `start`, the one the run was created with.
   * With `media`, the run only generates those images and videos of a course.
   */
  readonly input: Readonly<GenerationRunInput>;
  /**
   * The request, for its headers. Its body was already read. For a start
   * through the Runtime it carries that request's headers, without the
   * credential and principal headers the Runtime authenticated it by.
   */
  readonly request: Request;
  readonly origin: GenerationStartOrigin;
}

/**
 * How many courses one owner may have at once: a whole number from 1, or `null`
 * for no limit. One that is left out is the installation's own
 * (`OPENMAIC_MAX_ACTIVE_RUNS_PER_OWNER`, `OPENMAIC_MAX_WAITING_RUNS_PER_OWNER`).
 */
export interface GenerationRunLimits {
  /** In progress. Applies to a start, a confirmation and a Retry of the run. */
  readonly maxActive?: number | null;
  /** Waiting for their outline to be confirmed. Applies to a start. */
  readonly maxWaiting?: number | null;
}

/** The answer of {@link GenerationRunHooks.authorizeStart}. */
export type GenerationStartDecision =
  | {
      readonly allow: true;
      /**
       * Kept on the run (at most 8 KiB as JSON). After the `start`, they
       * replace the ones it has; left out, those stay.
       */
      readonly attributes?: GenerationRunAttributes;
      /** The owner's limits for this request. */
      readonly limits?: GenerationRunLimits;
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
  /** Stable host operation for a single-course task, including its first admission. */
  readonly operationId?: string;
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

/** What {@link GenerationRunHooks.authorizePblTeaching} is given. */
export interface PblTeachingContext {
  readonly principal: OwnerPrincipal;
  readonly courseId: string;
  readonly studyId: string;
  /** The request headers without credentials or cookies. */
  readonly headers: Headers;
}

export type PblTeachingDecision =
  | { readonly allow: true }
  | Extract<SessionTurnDecision, { allow: false }>;

/** What {@link GenerationRunHooks.authorizeExport} is given. */
export interface ExportContext {
  readonly principal: OwnerPrincipal;
  /** The id the export will have if it is registered. */
  readonly exportId: string;
  readonly courseId: string;
  /** What was asked for: the `format`, and the choices it has. */
  readonly options: Readonly<StartExportBody>;
  /** The request headers as for authorizeStart through the Runtime. */
  readonly headers: Headers;
}

export type ExportDecision =
  | { readonly allow: true }
  | Extract<GenerationStartDecision, { allow: false }>;

/** What {@link GenerationRunHooks.authorizeUpload} is given. */
export interface UploadContext {
  /** The principal the request resolved to. */
  readonly principal: OwnerPrincipal;
  /** The owner of the file (`principal.ownerId`). */
  readonly ownerId: string;
  /** The file's name, as the owner chose it. */
  readonly name: string;
  readonly mimeType: string;
  /** The size of the whole file; an upload of any other size is not accepted. */
  readonly bytes: number;
  /** The request's headers, without `authorization`, `cookie` and the Runtime's credentials. */
  readonly headers: Headers;
}

/** What {@link GenerationRunHooks.authorizeMaterial} is given. */
export type MaterialContext = {
  readonly materialId: string;
  /** The owner of the material (a claim moves materials with it). */
  readonly ownerId: string;
  readonly currentOwnerId: string;
  /** What `authorizeUpload` attached to the material; empty when nothing was. */
  readonly attributes: GenerationRunAttributes;
  readonly mimeType: string;
  /** The size of the file. */
  readonly bytes: number;
} & (
  | {
      /** The file itself, before anything reads it. */
      readonly stage: 'original';
      readonly read: () => Promise<Uint8Array>;
    }
  | {
      /** The text found in it, before it is kept. */
      readonly stage: 'text';
      readonly text: string;
    }
);

/** The answer of {@link GenerationRunHooks.authorizeMaterial}. */
export type MaterialDecision =
  | { readonly allow: true }
  | {
      readonly allow: false;
      /** One of the host's own: upper-case letters, digits and `_`. */
      readonly code: string;
      /** For a person, on one line; more than 300 characters are cut. The web app logs it only. */
      readonly message: string;
    };

/** The answer of {@link GenerationRunHooks.authorizeSessionTurn} and of `authorizeUpload`. */
export type SessionTurnDecision =
  | {
      readonly allow: true;
      /** Kept with the message or the material (at most 8 KiB as JSON), and never sent to a client. */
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
 * about it. Discriminated by `kind`, and more kinds may be added: act on the
 * ones you know, and call `execute` for any other.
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
       * `library`: a file of the knowledge base, which holds every upload and
       * what the agent saved there. `session`: a file attached to a
       * conversation before those were kept in the knowledge base.
       */
      readonly origin: 'library' | 'session';
      /** The owner of the material (a claim moves materials with it). */
      readonly ownerId: string;
      readonly currentOwnerId: string;
      /** What `authorizeUpload` attached to the material; empty when nothing was. */
      readonly attributes: GenerationRunAttributes;
      /** 1 for the first extraction after an upload or a Retry; more when it is tried again. */
      readonly attempt: number;
    }
  | {
      /**
       * The agent of the workbench working on a conversation, from its claim to
       * its next stop: its answer, a question to the owner, a failure.
       */
      readonly kind: 'agent-session';
      readonly sessionId: string;
      /** Present for single-course tasks even before the submitter receives the session id. */
      readonly operationId?: string;
      /** The owner of the conversation, as stored at the claim. */
      readonly ownerId: string;
      readonly currentOwnerId: string;
      /** The course id the conversation was created with. The agent may not have made that course yet. */
      readonly stageId: string;
      /**
       * What `authorizeSessionTurn` attached to the newest message; empty when
       * nothing was. A message that joins the run later does not change them.
       */
      readonly attributes: GenerationRunAttributes;
      /** 1 for the first claim after a message; more when the run is tried again. */
      readonly attempt: number;
      /** The previous holder stopped before it finished (a crash or a restart). */
      readonly takeover: boolean;
    }
  | {
      /** The one short model request that names a conversation, outside its runs. */
      readonly kind: 'session-title';
      readonly sessionId: string;
      /** The owner of the conversation, as stored. */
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
   * May this start create a run? Called for a start on
   * `POST /v1/generations`, `POST /api/generate-classroom` and the
   * media-only `POST /v1/generations/media` (when it creates a run), after
   * every built-in check (the body, the required models, the materials and
   * agents).
   *
   * It is asked before the transaction that creates the run, so it may use the
   * network or the host's own database, and the start can still be refused
   * after an `allow`: the owner's limits are decided in that transaction. Do
   * not charge here. Two requests at once with one `Idempotency-Key` both ask,
   * each with a `runId` of its own, and create one run. One repeated after it
   * was accepted does not ask.
   *
   * A refusal answers the request with the refusal's status, code and message.
   * A throw, a malformed answer or none within 5 seconds is a
   * `500 START_CHECK_FAILED`. In either case no run is created.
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
   * May this learner start a teaching step in a guided project or role-play?
   * Asked outside the transaction, including for an explicit retry. A refusal
   * leaves the study and command key untouched. Replays of accepted commands,
   * automatic follow-up steps and background recovery do not ask again.
   * Concurrent requests can both ask. Do not charge or reserve here.
   */
  readonly authorizePblTeaching?: (context: PblTeachingContext) => Promise<PblTeachingDecision>;
  /**
   * May the owner upload this file? Called when the upload of a material, or of
   * a course package to import (`application/zip`), is registered, after the
   * checks of its type and size and before anything is sent. The attributes of
   * an answer about a package are not kept.
   *
   * As for {@link authorizeSessionTurn}: it is asked outside any transaction,
   * the upload can still be refused after an `allow`, two requests at once with
   * one `Idempotency-Key` both ask, and one repeated after it was accepted does
   * not. So do not charge here. After a refusal, a throw, a malformed answer or
   * none within 5 seconds (a `500`) there is no material.
   */
  readonly authorizeUpload?: (context: UploadContext) => Promise<SessionTurnDecision>;

  /**
   * Before a course is exported to a file, in every format (`options.format`),
   * outside the transaction that takes its slot.
   */
  readonly authorizeExport?: (context: ExportContext) => Promise<ExportDecision>;
  /**
   * May this file be used? Asked in the background about every upload: first
   * about the file (`original`), then about the text read from it (`text`),
   * also when that text is one an earlier upload of the same file already has.
   *
   * Until both were allowed, the owner can attach the material, but the agent
   * gets neither the file nor anything found in it, and a course that uses it
   * waits. After a refusal its processing has failed with the reason `refused`
   * and the host's code and message: nothing found in it is kept, it cannot be
   * attached or used for a course, and it is not tried again by itself. The
   * owner can still open their own file, delete it, or have it processed, and
   * so asked about, again.
   *
   * A throw, a malformed answer or none within 30 minutes is no `allow`: the
   * extraction is tried again, at most three times in all, and then fails.
   * Every try asks from the start, so answer the same for the same material.
   * Materials processed before the hook was registered are not asked about.
   */
  readonly authorizeMaterial?: (context: MaterialContext) => Promise<MaterialDecision>;
  /**
   * Runs one claimed execution: of a run (every claim: the first, a
   * takeover after a lease went stale, the claim after a Retry or an outline
   * confirmation, one for a paused or completed run's media), of a
   * material's background extraction, of the agent on a conversation, or of
   * the request that names one. Must call `execute` once and answer
   * what it answers. A throw before `execute` refuses the execution: the
   * run pauses at its step (its pending media fails, for a media-only
   * execution) with the classified failure, the extraction fails, or the
   * agent's run fails and the message stays for the next one, or the
   * conversation has no title for now. Call `execute`
   * for a `kind` you do not know.
   */
  readonly wrapExecution?: <T>(
    context: GenerationExecutionContext,
    execute: () => Promise<T>,
  ) => Promise<T>;
  /**
   * What a failure means, consulted before the built-in retry and failure
   * code decisions of a step, a media item, a material extraction and a run
   * of the agent, which `retryable: false` keeps from being tried again.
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

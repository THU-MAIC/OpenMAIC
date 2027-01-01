/**
 * The host hook around the requests this server sends to paid services: models,
 * speech, images, video, search, hosted page reading and document parsing.
 *
 * Registered once, at server bootstrap (see `./registry.ts`). With nothing
 * registered, every request is sent exactly as it was before the hook existed.
 */

/** What a request is for, by the service it goes to. */
export type ServiceCallKind =
  | 'llm'
  | 'tts'
  | 'asr'
  | 'image'
  | 'video'
  | 'web-search'
  | 'web-fetch'
  | 'document';

/** Whom a request is sent for, and the work it belongs to. */
export interface ServiceCaller {
  /** The owner whose usage this is: the account an anonymous owner was claimed into, once it was. */
  readonly ownerId: string;
  /** The course generation. */
  readonly runId?: string;
  /** The conversation with the agent. */
  readonly sessionId?: string;
  /** The uploaded file. */
  readonly materialId?: string;
  /** A teaching step or report analysis. One attempt can make several service calls. */
  readonly pbl?: {
    readonly studyId: string;
    /** Stable across retries within this study. */
    readonly stepId: string;
    /** A new claim of the step gets a new attempt, distinct from the request's callId. */
    readonly attemptId: string;
  };
  /**
   * The course, once there is one. For a request of a page ({@link headers}) it is
   * the one the page says it shows; nothing has checked that the owner may open it.
   */
  readonly courseId?: string;
  /**
   * The headers of the page's request, without its credentials (`authorization`,
   * `cookie`). Absent in the background and for requests of the Runtime.
   */
  readonly headers?: Headers;
}

/** The document a `document` request is part of. */
export interface ServiceCallDocument {
  /** The same for every request of one parsing of a document, those of its parts included. */
  readonly id: string;
  /**
   * The pages this part holds, counted from 1, and those of the whole document,
   * for a PDF that is sent in parts. Parts are sent at once and end in any order.
   */
  readonly pages?: { readonly first: number; readonly last: number; readonly total: number };
}

/** What {@link ServiceCallHooks.fetch} is told of a request. */
export interface ServiceCallContext extends Partial<ServiceCaller> {
  readonly kind: ServiceCallKind;
  /**
   * What the request is for within its kind, such as `agent-runtime` (the
   * agent's answer), `conversation-title` (naming the conversation) or
   * `quiz-grade`. New values may appear in any release.
   */
  readonly purpose: string;
  /**
   * Identifies one piece of paid work. Every attempt has an id of its own: an
   * automatic retry, a fallback model and a request sent again after a broken
   * stream are new work to the service. The requests that follow up accepted
   * work ({@link followUp}) repeat its id.
   */
  readonly callId: string;
  /**
   * The request asks about, feeds or collects work the service has accepted:
   * a poll of a video, the upload of a document's bytes. It is not to be charged
   * again, and refusing it loses what was paid for.
   */
  readonly followUp: boolean;
  /** Set for `document` only. */
  readonly document?: ServiceCallDocument;
}

/** The answer that keeps a request from being sent. It is not tried again by itself. */
export interface ServiceCallRefusal {
  readonly allow: false;
  /** The HTTP status a page's request is answered with: 400-499, but not 401. */
  readonly status: number;
  /** The error code: upper-case letters, digits and `_`. */
  readonly code: string;
  readonly message: string;
  /** Added to the answer of a page's request (a `Retry-After`, say). */
  readonly headers?: HeadersInit;
}

export interface ServiceCallHooks {
  /** Short label for logs and boot errors. */
  readonly name: string;
  /**
   * Called for every request, retries included, in the process that sends it.
   * Answer what `next(request)` answers, or a {@link ServiceCallRefusal}.
   *
   * - To change the address, the credentials or the body, call `next` with
   *   another `Request`. The address rules of the original request still apply.
   * - To read the response, read `response.clone()` and return the response
   *   without waiting for it: a model's answer streams through it. The copy ends
   *   when the response does, and fails when the response is cut off.
   * - `request.signal` aborts when the caller stops waiting.
   *
   * A throw fails the call. In background work the `classifyFailure` of the
   * generation run hooks is asked what it means, as for any other failure.
   */
  readonly fetch: (
    context: ServiceCallContext,
    request: Request,
    next: (request: Request) => Promise<Response>,
  ) => Promise<Response | ServiceCallRefusal>;
}

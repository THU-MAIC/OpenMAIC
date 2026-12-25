/**
 * Host lifecycle event names, importable from
 * both sides of the wire.
 *
 * This lives outside `lib/server/` and imports nothing on purpose. These names
 * are needed by the server (which emits them into the durable log) AND by the
 * browser (which must subscribe to each NAMED SSE frame by name: an
 * `EventSource` delivers `event: user_question` only to a listener registered
 * for that exact type, never to `onmessage`). The storage package also exports advisory lifecycle names. This host set remains
 * separate because it adds presentation-level events and is the browser-safe
 * subscription source; importing it must never pull a database dependency into
 * the client bundle.
 */
export interface StageLinkLifecycleData {
  stageId: string;
  title: string;
  url: string;
}

/**
 * Payload of the `context_compacted` lifecycle event: the run's context
 * compaction replaced earlier messages with a summary before the next model
 * call. The summary is already durable in the session's entry tree; carrying
 * it here too is what lets the chat fold paint the compaction divider from
 * the event log alone, identically live and on replay.
 */
export interface ContextCompactedLifecycleData {
  /** The summary the compaction generated, verbatim. */
  summary: string;
  tokensBefore: number;
  tokensAfter: number;
  messagesBefore: number;
  messagesAfter: number;
}

/**
 * Payload of the `media_ready` lifecycle event: an asynchronous media
 * generation job (started by the `generate_video` tool) settled.
 */
export interface MediaReadyLifecycleData {
  /** The `gen_vid_<id>` placeholder the tool returned for the agent to patch onto an element. */
  ref: string;
  stageId: string;
  status: 'done' | 'failed';
  /** Server-relative renderable src (`/api/classroom-media/...`) when done. */
  src?: string;
  mime?: string;
  durationSec?: number;
  /** Stable provider-neutral code from MEDIA_TOOL_ERROR_REASONS when failed. */
  errorCode?: string;
}

export const HOST_AGENT_LIFECYCLE = {
  sessionStart: 'session_start',
  sessionResumed: 'session_resumed',
  /** A deleted personal Skill was unbound; the current message continues normally. */
  skillDetached: 'skill_detached',
  checkpoint: 'checkpoint',
  sessionEnd: 'session_end',
  /**
   * The run stopped WITHOUT a terminal status: the runner is shutting down
   * (deploy) or lost the lease. Not terminal — the session row stays
   * `running`, and the instance that steals it appends `session_resumed`.
   */
  sessionInterrupted: 'session_interrupted',
  /**
   * A message from the user, written by the CONTROL PLANE the moment it is
   * received — before any run or steer acts on it, so a crash loses nothing.
   * `data.delivery` is 'steer' (session was running; the worker injects it
   * mid-run) or 'queued' (session was idle; it drives the next run).
   */
  userMessage: 'user_message',
  /** Sub-step progress inside one long tool call (per-LLM-round-trip). */
  trace: 'trace',
  /**
   * The run's context compaction replaced earlier messages with a summary
   * before the next model call. `data` is {@link ContextCompactedLifecycleData}.
   * Durable on purpose: a conversation that silently forgets its own past is a
   * bug report, and the fold renders a divider ("earlier messages were
   * summarized") that must survive refresh and replay. An old frontend that
   * does not know the type ignores it (the chat fold's default case) and loses
   * nothing but the explanation.
   */
  contextCompacted: 'context_compacted',
  /**
   * The run's reasoning handed over to visible text: the first update of the
   * current message that carries text after carrying thinking. The chat fold
   * settles the streaming thinking bar on THIS durable frame, so the bar's
   * clock stops at the same instant live and on replay — token deltas are
   * volatile (compacted away on replay), a part's completion must not be.
   */
  thinkingEnd: 'thinking_end',
  /** Quiet progress/completion marker for a material attached to this session. */
  materialExtraction: 'material_extraction',
  /**
   * The agent asked the user a question and the run ended on it (ask_user is
   * terminal for the current run). `data` is the COMPLETE question envelope
   * the ask_user tool validated and echoed in its result:
   *
   *   {
   *     question: string,
   *     details?: string,
   *     options?: { id: string; label: string; recommended?: true; autoConfirm?: true }[],
   *     multiSelect?: boolean
   *   }
   *
   * The user answers through a nonblank ordinary message (postUserMessage),
   * which requeues the session for a new run; a textless material attachment
   * stays queued behind the question. There is deliberately NO
   * answer-correlation id — the question is a UI affordance (a question card,
   * `components/workbench/chat/question-card.tsx`, plus the pinned panel above
   * the composer), and the answer is simply the next nonblank user message,
   * which is also what retires it. An old frontend that does not know this
   * type ignores it (the chat fold's default case) and loses nothing but the
   * affordance.
   */
  userQuestion: 'user_question',
  /**
   * A tool produced or returned a stage link. `data` is
   * `{ stageId, title, url }`. The workbench opens each stageId only on its
   * first appearance in that session; later events for the same stage are
   * intentionally inert so a user's manual navigation is never overridden.
   *
   * DURABLE COMPAT: the pre-rename event name `course_link` is already written
   * into historical session logs. Emitters only ever write `stage_link`, but
   * the browser must keep accepting BOTH names on replay — the fold's reducer
   * matches both with identical semantics, and `WORKBENCH_EVENT_TYPES` keeps
   * subscribing to the old name (see `use-workbench-session.ts`).
   */
  stageLink: 'stage_link',
  /**
   * The owner's course LIBRARY changed shape — a course or folder was created,
   * a course was filed somewhere else, or a course was renamed. `data` is
   * `{ change: 'stage_created' | 'folder_created' | 'stage_moved' | 'stage_renamed', ... }`,
   * and
   * the payload's detail is diagnostic only: the workbench folds this into a
   * counter (`WorkbenchFold.libraryRevision`) and the workspace answers by
   * refetching the authoritative list, exactly as it already answers the first
   * committed page (`course-discovery-sync.ts`). Deliberately ONE event
   * for all four: the consumer's question is never "what changed" but "is my
   * tree stale", and the server is not the right place to diff a tree the client
   * is about to refetch anyway.
   *
   * This is what makes `create_stage` / `create_folder` / `move_to_folder` /
   * `rename_stage` show
   * up in the left rail without a reload. Page checkpoints do NOT emit it — a
   * page landing inside a course the tree already lists is not a library change,
   * and the existing first-page trigger already covers the one case where it is.
   */
  libraryChanged: 'library_changed',
  /**
   * An async media generation job settled. Emitted by the `generate_video`
   * background job AFTER its tool call returned — possibly after the whole
   * run ended — so it is written through the session-level control channel
   * (`appendControlEvent`), never the lease-guarded run channel; the durable
   * log therefore carries it and SSE clients receive/replay it like any other
   * frame. `data` is {@link MediaReadyLifecycleData}. The workbench folds it
   * into the media-generation store keyed by `ref`, which is how a video
   * element still carrying the placeholder leaves its skeleton state.
   */
  mediaReady: 'media_ready',
} as const;

/**
 * Interruption reasons written into {@link HOST_AGENT_LIFECYCLE.sessionInterrupted}
 * events. Defined here so the runner (the writer) and the workbench fold /
 * PBL projector (the readers) share one spelling. A bare string literal
 * elsewhere degrades silently to "recovering" if it drifts — exactly what
 * this change removes — so import these instead.
 */
export const SESSION_INTERRUPT_REASONS = {
  /** The runner was force-aborted (drain window closed, cancel was lost). */
  runnerShutdown: 'runner shutdown',
  /** Another worker holds the lease. */
  leaseLost: 'lease lost',
  /** Runner emitted a non-lifecycle event before the first lifecycle frame. */
  tripwire: 'runner event-order tripwire',
  /**
   * The runner parked mid-answer at a step boundary: the current step
   * finished normally and another instance will continue it. Silent on the
   * workbench — no "recovering" row, no "resumed" row.
   */
  cleanHandoff: 'clean handoff',
} as const;

/**
 * Resume reasons written into {@link HOST_AGENT_LIFECYCLE.sessionResumed}
 * events. Paired with {@link SESSION_INTERRUPT_REASONS}: a clean handoff
 * resumes as `clean_handoff`, not `crash`.
 */
export const SESSION_RESUME_REASONS = {
  followUp: 'follow_up',
  /** A clean step-boundary handoff. */
  cleanHandoff: 'clean_handoff',
  /** A run that was cut off mid-step (the force abort, a lease loss, a crash). */
  crash: 'crash',
} as const;

/** Every lifecycle event name the runner and control plane can write. */
export type HostAgentLifecycleEventType =
  (typeof HOST_AGENT_LIFECYCLE)[keyof typeof HOST_AGENT_LIFECYCLE];

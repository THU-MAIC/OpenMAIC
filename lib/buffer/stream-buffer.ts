import type { DirectorState } from '@/lib/types/chat';

/**
 * StreamBuffer — unified presentation pacing layer.
 *
 * Sits between data sources (SSE stream / PlaybackEngine) and React state.
 * Events are pushed into an ordered queue; a fixed-rate tick loop reveals
 * text character-by-character and fires typed callbacks so both the Chat
 * area and the Roundtable bubble consume identically-paced content.
 *
 * Key invariants:
 *   - ONE source of pacing (this tick loop) — no double typewriter.
 *   - pause() is O(1) instant — tick returns immediately.
 *   - Actions fire only when the tick cursor reaches them (after preceding text).
 *   - Roundtable sees only the current speech segment (resets on action / agent switch).
 */

// ─── Buffer Item Types ───────────────────────────────────────────────

export interface AgentStartItem {
  kind: 'agent_start';
  messageId: string;
  agentId: string;
  agentName: string;
  avatar?: string;
  color?: string;
}

export interface AgentEndItem {
  kind: 'agent_end';
  messageId: string;
  agentId: string;
}

export interface TextItem {
  kind: 'text';
  messageId: string;
  agentId: string;
  /** Unique ID for this text part — distinguishes multiple text items within one message (e.g. lecture). */
  partId: string;
  /** Growable — SSE deltas append here. */
  text: string;
  /** When true, no more text will be appended. Tick can advance past once fully revealed. */
  sealed: boolean;
}

export interface ActionItem {
  kind: 'action';
  messageId: string;
  actionId: string;
  actionName: string;
  params: Record<string, unknown>;
  agentId: string;
}

export interface ThinkingItem {
  kind: 'thinking';
  stage: string;
  agentId?: string;
}

export interface CueUserItem {
  kind: 'cue_user';
  fromAgentId?: string;
  prompt?: string;
  options?: string[];
}

export interface DoneItem {
  kind: 'done';
  totalActions: number;
  totalAgents: number;
  agentHadContent?: boolean;
  teachingAgentFailedOrEmpty?: boolean;
  cueUserReceived?: boolean;
  sessionClosed?: boolean;
  endReason?: string;
  directorState?: DirectorState;
}

export interface ErrorItem {
  kind: 'error';
  message: string;
}

export type BufferItem =
  | AgentStartItem
  | AgentEndItem
  | TextItem
  | ActionItem
  | ThinkingItem
  | CueUserItem
  | DoneItem
  | ErrorItem;

// ─── Callbacks ───────────────────────────────────────────────────────

export interface StreamBufferCallbacks {
  onAgentStart(data: AgentStartItem): void;
  onAgentEnd(data: AgentEndItem): void;
  /**
   * Fired each tick while a text item is being revealed.
   * @param messageId  — which message to update
   * @param partId     — unique ID for this text part (stable across ticks)
   * @param revealedText — text visible so far (slice of full text)
   * @param isComplete — true when this text item is fully revealed AND sealed
   */
  onTextReveal(messageId: string, partId: string, revealedText: string, isComplete: boolean): void;
  /** Fired when tick reaches an action item. Callers should execute the effect + add badge. */
  onActionReady(messageId: string, data: ActionItem, signal: AbortSignal): void | Promise<void>;
  /**
   * Unified speech feed for the Roundtable bubble.
   * Reports only the CURRENT segment text (resets on action / agent switch).
   * Called with (null, null) when buffer completes or is disposed.
   */
  onLiveSpeech(text: string | null, agentId: string | null): void;
  /**
   * Speech progress ratio for the Roundtable bubble auto-scroll.
   * Fired each tick during text reveal: ratio = charCursor / totalTextLength.
   * Called with null when buffer completes or is disposed.
   */
  onSpeechProgress(ratio: number | null): void;
  onThinking(data: { stage: string; agentId?: string } | null): void;
  onCueUser(fromAgentId?: string, prompt?: string, options?: string[]): void;
  onDone(data: {
    totalActions: number;
    totalAgents: number;
    agentHadContent?: boolean;
    teachingAgentFailedOrEmpty?: boolean;
    cueUserReceived?: boolean;
    sessionClosed?: boolean;
    endReason?: string;
    directorState?: DirectorState;
  }): void;
  onError(message: string): void;
  onSegmentSealed?: (
    messageId: string,
    partId: string,
    fullText: string,
    agentId: string | null,
  ) => void;
  /**
   * When provided, called after a text item is fully revealed and sealed.
   * If it returns true, the tick loop will NOT advance to the next item —
   * the bubble stays on the current text (e.g. waiting for TTS playback to finish).
   * It is given the revealed item's ids, so it can answer for that segment.
   */
  shouldHoldAfterReveal?: (
    messageId?: string,
    partId?: string,
  ) => { holding: boolean; segmentDone: number } | boolean;
}

// ─── Options ─────────────────────────────────────────────────────────

export interface StreamBufferOptions {
  /** Milliseconds between ticks. Default: 30 */
  tickMs?: number;
  /** Characters revealed per tick. Default: 1  (≈33 chars/s) */
  charsPerTick?: number;
  /**
   * Fixed delay (ms) after a text segment is fully revealed before advancing
   * to the next item. Gives the reader a breathing pause after each speech
   * block. Default: 0 (no delay).
   */
  postTextDelayMs?: number;
  /**
   * Delay (ms) after firing an action callback before advancing to the next
   * item. Gives action animations time to play out. Default: 0.
   */
  actionDelayMs?: number;
}

// ─── StreamBuffer Class ──────────────────────────────────────────────

export class StreamBuffer {
  // Queue
  private items: BufferItem[] = [];
  private readIndex = 0;
  private charCursor = 0;

  // Roundtable segment tracking
  private currentSegmentText = '';
  private currentAgentId: string | null = null;
  /**
   * The agent whose text is arriving now. `currentAgentId` follows the playhead,
   * which can still be on an earlier agent while the stream has moved on.
   */
  private streamAgentId: string | null = null;

  // Control
  private _paused = false;
  private _disposed = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  // Dwell / delay counters (in ticks)
  private _dwellTicksRemaining = 0;
  /** True when a text item's post-delay has elapsed and we're waiting for TTS to finish. */
  private _holdingForTTS = false;
  private _holdSegmentSnapshot = -1;
  /** The text item the playhead is holding on while its speech plays. */
  private _heldText: { messageId: string; partId: string } | null = null;
  /** Blocks queue advancement until the current action effect has completed. */
  private _actionCompletion: Promise<void> | null = null;
  private _flushing = false;
  private _flushPromise: Promise<void> | null = null;
  private readonly lifecycleAbortController = new AbortController();

  // Config
  private readonly tickMs: number;
  private playbackRate = 1;
  private readonly charsPerTick: number;
  private readonly postTextDelayTicks: number;
  private readonly actionDelayTicks: number;
  private readonly cb: StreamBufferCallbacks;
  private partCounter = 0;
  private _drained = false;
  private _drainResolve: (() => void) | null = null;
  private _drainReject: ((err: Error) => void) | null = null;

  constructor(callbacks: StreamBufferCallbacks, options?: StreamBufferOptions) {
    this.cb = callbacks;
    this.tickMs = options?.tickMs ?? 30;
    this.charsPerTick = options?.charsPerTick ?? 1;
    this.postTextDelayTicks = Math.ceil((options?.postTextDelayMs ?? 0) / this.tickMs);
    this.actionDelayTicks = Math.ceil((options?.actionDelayMs ?? 0) / this.tickMs);
  }

  // ─── Push Methods ────────────────────────────────────────────────

  pushAgentStart(data: Omit<AgentStartItem, 'kind'>): void {
    if (this._disposed) return;
    this.sealLastText();
    this.streamAgentId = data.agentId;
    this.items.push({ kind: 'agent_start', ...data });
  }

  pushAgentEnd(data: Omit<AgentEndItem, 'kind'>): void {
    if (this._disposed) return;
    this.sealLastText();
    this.items.push({ kind: 'agent_end', ...data });
  }

  /**
   * Append text for a message.
   * If the last queue item is an unsealed text item for the same messageId,
   * the delta is appended in-place. Otherwise a new text item is created.
   */
  pushText(messageId: string, delta: string, agentId?: string): void {
    if (this._disposed) return;
    const last = this.items[this.items.length - 1];
    if (last && last.kind === 'text' && last.messageId === messageId && !last.sealed) {
      last.text += delta;
    } else {
      this.items.push({
        kind: 'text',
        messageId,
        agentId: agentId ?? this.streamAgentId ?? this.currentAgentId ?? '',
        partId: `p${this.partCounter++}`,
        text: delta,
        sealed: false,
      });
    }
  }

  /** Mark the current (last) text item as complete — no more appends expected. */
  sealText(messageId: string): void {
    if (this._disposed) return;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (item.kind === 'text' && item.messageId === messageId && !item.sealed) {
        item.sealed = true;
        break;
      }
    }
  }

  /**
   * End the current text segment at a boundary that has no queue item of its
   * own, such as a whiteboard change that is applied as soon as it arrives.
   */
  sealSegment(): void {
    if (this._disposed) return;
    this.sealLastText();
  }

  pushAction(data: Omit<ActionItem, 'kind'>): void {
    if (this._disposed) return;
    this.sealLastText();
    this.items.push({ kind: 'action', ...data });
  }

  pushThinking(data: { stage: string; agentId?: string }): void {
    if (this._disposed) return;
    this.items.push({ kind: 'thinking', ...data });
  }

  pushCueUser(data: { fromAgentId?: string; prompt?: string; options?: string[] }): void {
    if (this._disposed) return;
    this.items.push({ kind: 'cue_user', ...data });
  }

  pushDone(data: {
    totalActions: number;
    totalAgents: number;
    agentHadContent?: boolean;
    teachingAgentFailedOrEmpty?: boolean;
    cueUserReceived?: boolean;
    sessionClosed?: boolean;
    endReason?: string;
    directorState?: DirectorState;
  }): void {
    if (this._disposed) return;
    this.sealLastText();
    this.items.push({ kind: 'done', ...data });
  }

  pushError(message: string): void {
    if (this._disposed) return;
    this.items.push({ kind: 'error', message });
  }

  // ─── Control ─────────────────────────────────────────────────────

  /** Start the tick loop. Idempotent — calling twice is safe. */
  start(): void {
    if (this._disposed || this.timer) return;
    this.timer = setInterval(() => this.tick(), this.tickMs / this.playbackRate);
  }

  /** Change reading pace without replacing the queue, its current position or its pause. */
  setPlaybackRate(rate: number): void {
    if (!(rate > 0) || !Number.isFinite(rate) || rate === this.playbackRate) return;
    this.playbackRate = rate;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.start();
    }
  }

  /** Instantly pause — tick becomes a no-op. */
  pause(): void {
    this._paused = true;
  }

  /** Resume from exactly where we left off. */
  resume(): void {
    this._paused = false;
  }

  /**
   * Returns a Promise that resolves when the buffer has processed all items
   * including the final `done` item. Rejects if the buffer is disposed/shutdown
   * before draining completes.
   *
   * NOTE: This will block indefinitely while the buffer is paused, by design.
   * Buffer-level pause (see `livePausedRef` in use-chat-sessions) freezes ALL
   * forward progress — the tick loop is a no-op while `_paused` is true, so
   * no items are processed and drain never fires until resumed.
   */
  waitUntilDrained(): Promise<void> {
    if (this._drained) {
      return Promise.resolve();
    }
    if (this._disposed) {
      return Promise.reject(new Error('Buffer already disposed'));
    }
    return new Promise<void>((resolve, reject) => {
      this._drainResolve = resolve;
      this._drainReject = reject;
    });
  }

  get paused(): boolean {
    return this._paused;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  /** Resolves after an action that already started has finished mutating presentation state. */
  waitForCurrentAction(): Promise<void> {
    return this._actionCompletion ?? Promise.resolve();
  }

  /**
   * Flush: instantly reveal everything remaining.
   * Used when restoring persisted sessions or force-completing.
   */
  flush(): Promise<void> {
    if (this._disposed) return Promise.resolve();
    if (this._flushPromise) return this._flushPromise;

    const flushPromise = this.flushRemaining().finally(() => {
      if (this._flushPromise === flushPromise) {
        this._flushPromise = null;
      }
    });
    this._flushPromise = flushPromise;
    return flushPromise;
  }

  private async flushRemaining(): Promise<void> {
    this._flushing = true;
    try {
      await this._actionCompletion;
      if (this._disposed) return;
      while (this.readIndex < this.items.length) {
        if (this._disposed) return;
        const item = this.items[this.readIndex];
        switch (item.kind) {
          case 'text':
            this.cb.onTextReveal(item.messageId, item.partId, item.text, true);
            if (this._disposed) return;
            this.currentSegmentText = item.text;
            this.cb.onLiveSpeech(this.currentSegmentText, this.currentAgentId);
            if (this._disposed) return;
            this.cb.onSpeechProgress(1);
            break;
          case 'action':
            this.currentSegmentText = '';
            await this.trackAction(item);
            if (this._disposed) return;
            this.cb.onLiveSpeech(null, this.currentAgentId);
            break;
          case 'agent_start':
            this.currentAgentId = item.agentId;
            this.currentSegmentText = '';
            this.cb.onThinking(null); // Agent selected — clear thinking indicator
            if (this._disposed) return;
            this.cb.onAgentStart(item);
            if (this._disposed) return;
            this.cb.onLiveSpeech(null, item.agentId);
            break;
          case 'agent_end':
            this.cb.onAgentEnd(item);
            break;
          case 'thinking':
            this.cb.onThinking(item);
            break;
          case 'cue_user':
            if (item.options) this.cb.onCueUser(item.fromAgentId, item.prompt, item.options);
            else this.cb.onCueUser(item.fromAgentId, item.prompt);
            break;
          case 'done':
            this.cb.onLiveSpeech(null, null);
            if (this._disposed) return;
            this.cb.onSpeechProgress(null);
            if (this._disposed) return;
            this.cb.onThinking(null);
            if (this._disposed) return;
            this.cb.onDone(item);
            this.resolveDrain();
            break;
          case 'error':
            this.cb.onError(item.message);
            break;
        }
        this.readIndex++;
        this.charCursor = 0;
      }
    } finally {
      this._flushing = false;
    }
  }

  /** Stop tick loop, release resources. No more callbacks after this. */
  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.lifecycleAbortController.abort();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // Reject waiting drain promise
    this._drainReject?.(new Error('Buffer disposed'));
    this._drainResolve = null;
    this._drainReject = null;
    // Final cleanup signal
    this.cb.onLiveSpeech(null, null);
    this.cb.onSpeechProgress(null);
  }

  /**
   * Stop the tick timer and mark disposed WITHOUT firing final onLiveSpeech.
   * Used when replacing a buffer (e.g. resume after soft-pause) to avoid
   * the dispose callback clearing roundtable state via a stale microtask.
   */
  shutdown(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.lifecycleAbortController.abort();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // Reject waiting drain promise
    this._drainReject?.(new Error('Buffer shutdown'));
    this._drainResolve = null;
    this._drainReject = null;
  }

  // ─── Internals ───────────────────────────────────────────────────

  /** Seal the last text item in the queue (if any). */
  private sealLastText(): void {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (item.kind === 'text' && !item.sealed) {
        item.sealed = true;
        // The item's own agent, fixed when its text arrived. The playhead's
        // agent can still be an earlier speaker, whose voice would be wrong.
        this.cb.onSegmentSealed?.(item.messageId, item.partId, item.text, item.agentId || null);
        break;
      }
      // Stop searching once we hit a non-text item
      if (item.kind !== 'text') break;
    }
  }

  private resolveDrain(): void {
    this._drained = true;
    this._drainResolve?.();
    this._drainResolve = null;
    this._drainReject = null;
  }

  private tick(): void {
    if (this._paused || this._disposed || this._flushing) return;

    // Honour dwell / action-delay countdown before advancing
    if (this._dwellTicksRemaining > 0) {
      this._dwellTicksRemaining--;
      if (this._dwellTicksRemaining === 0 && this._holdingForTTS) {
        // Post-text delay just finished — fall through to the TTS hold check below
      } else {
        return;
      }
    }

    if (this._actionCompletion) return;

    // TTS hold: after post-text delay, keep the bubble on screen while audio plays
    if (this._holdingForTTS) {
      const result = this.cb.shouldHoldAfterReveal?.(
        this._heldText?.messageId,
        this._heldText?.partId,
      );
      if (result) {
        if (typeof result === 'object') {
          if (!result.holding) {
            // TTS queue empty — release
            this._holdingForTTS = false;
            this._holdSegmentSnapshot = -1;
            this.advanceNonText();
            return;
          }
          if (result.segmentDone !== this._holdSegmentSnapshot) {
            // A segment just finished — release even if next segment is starting
            this._holdingForTTS = false;
            this._holdSegmentSnapshot = -1;
            this.advanceNonText();
            return;
          }
          return; // Same segment still playing — stay on current item
        }
        // Boolean form (legacy): hold as long as true
        return;
      }
      this._holdingForTTS = false;
      this._holdSegmentSnapshot = -1;
      // TTS done — continue to process next item
      this.advanceNonText();
      return;
    }

    const item = this.items[this.readIndex];
    if (!item) return; // Queue empty or caught up — wait

    switch (item.kind) {
      case 'text': {
        // Advance character cursor
        this.charCursor = Math.min(this.charCursor + this.charsPerTick, item.text.length);
        const revealed = item.text.slice(0, this.charCursor);
        const fullyRevealed = this.charCursor >= item.text.length;
        const isComplete = fullyRevealed && item.sealed;

        // Update chat area
        this.cb.onTextReveal(item.messageId, item.partId, revealed, isComplete);

        // Update roundtable (current segment only).
        // Use this.currentAgentId (set when tick processes agent_start) rather than
        // item.agentId — push-time race means item.agentId can carry a stale value
        // from the previous agent when SSE pushes outpace the tick loop.
        this.currentSegmentText = revealed;
        this.cb.onLiveSpeech(this.currentSegmentText, this.currentAgentId);
        this.cb.onSpeechProgress(item.text.length > 0 ? this.charCursor / item.text.length : 1);

        // Advance to next item if fully revealed and sealed
        if (isComplete) {
          this.readIndex++;
          this.charCursor = 0;

          this._heldText = { messageId: item.messageId, partId: item.partId };

          // Fixed pause after text finishes — gives the reader a breathing gap
          // before the next action or agent turn fires.
          if (this.postTextDelayTicks > 0) {
            this._dwellTicksRemaining = this.postTextDelayTicks;
            // If TTS hold callback exists, mark that we need to check it after delay
            if (this.cb.shouldHoldAfterReveal) {
              this._holdingForTTS = true;
              const snap = this.cb.shouldHoldAfterReveal(item.messageId, item.partId);
              this._holdSegmentSnapshot = typeof snap === 'object' ? snap.segmentDone : -1;
            }
            return; // next tick will count down, then advanceNonText
          }

          // No post-text delay — check TTS hold immediately
          {
            const result = this.cb.shouldHoldAfterReveal?.(item.messageId, item.partId);
            if (result) {
              this._holdingForTTS = true;
              this._holdSegmentSnapshot = typeof result === 'object' ? result.segmentDone : -1;
              return; // TTS still playing — hold here
            }
          }

          // Process any immediately-advanceable items in the same tick
          // (e.g. action badges right after text)
          this.advanceNonText();
        }
        // If fullyRevealed but !sealed: wait for more SSE deltas
        break;
      }

      // Non-text items are processed immediately
      case 'agent_start':
        this.currentAgentId = item.agentId;
        this.currentSegmentText = '';
        this.cb.onThinking(null); // Agent selected — clear thinking indicator
        this.cb.onAgentStart(item);
        this.cb.onLiveSpeech(null, item.agentId);
        this.readIndex++;
        this.charCursor = 0;
        this.advanceNonText();
        break;

      case 'agent_end':
        this.cb.onAgentEnd(item);
        this.readIndex++;
        this.charCursor = 0;
        this.advanceNonText();
        break;

      case 'action':
        this.startAction(item);
        break;

      case 'thinking':
        this.cb.onThinking(item);
        this.readIndex++;
        this.charCursor = 0;
        this.advanceNonText();
        break;

      case 'cue_user':
        if (item.options) this.cb.onCueUser(item.fromAgentId, item.prompt, item.options);
        else this.cb.onCueUser(item.fromAgentId, item.prompt);
        this.readIndex++;
        this.charCursor = 0;
        this.advanceNonText();
        break;

      case 'done':
        this.cb.onLiveSpeech(null, null);
        this.cb.onSpeechProgress(null);
        this.cb.onThinking(null);
        this.cb.onDone(item);
        this.readIndex++;
        this.charCursor = 0;
        // Stop the timer — nothing more to process
        if (this.timer) {
          clearInterval(this.timer);
          this.timer = null;
        }
        this.resolveDrain();
        break;

      case 'error':
        this.cb.onError(item.message);
        this.readIndex++;
        this.charCursor = 0;
        this.advanceNonText();
        break;
    }
  }

  /**
   * After processing a non-text item, keep advancing through consecutive
   * non-text items in the same tick. Stop when we hit a text item or
   * the end of the queue — the next tick will handle the text item
   * (so we don't skip the character-by-character reveal).
   *
   * Also stops when an action triggers a delay so its animation can play.
   */
  private advanceNonText(): void {
    while (this.readIndex < this.items.length) {
      const next = this.items[this.readIndex];
      if (next.kind === 'text') break; // Let the next tick handle text

      switch (next.kind) {
        case 'agent_start':
          this.currentAgentId = next.agentId;
          this.currentSegmentText = '';
          this.cb.onThinking(null); // Agent selected — clear thinking indicator
          this.cb.onAgentStart(next);
          this.cb.onLiveSpeech(null, next.agentId);
          break;
        case 'agent_end':
          this.cb.onAgentEnd(next);
          break;
        case 'action':
          this.startAction(next);
          return;
        case 'thinking':
          this.cb.onThinking(next);
          break;
        case 'cue_user':
          if (next.options) this.cb.onCueUser(next.fromAgentId, next.prompt, next.options);
          else this.cb.onCueUser(next.fromAgentId, next.prompt);
          break;
        case 'done':
          this.cb.onLiveSpeech(null, null);
          this.cb.onSpeechProgress(null);
          this.cb.onThinking(null);
          this.cb.onDone(next);
          this.readIndex++;
          this.charCursor = 0;
          if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
          }
          this.resolveDrain();
          return; // done — stop advancing
        case 'error':
          this.cb.onError(next.message);
          break;
      }
      this.readIndex++;
      this.charCursor = 0;
    }
  }

  private startAction(item: ActionItem): void {
    this.currentSegmentText = '';
    this.cb.onLiveSpeech(null, this.currentAgentId);
    this.readIndex++;
    this.charCursor = 0;
    this._dwellTicksRemaining = this.actionDelayTicks;

    void this.trackAction(item);
  }

  private trackAction(item: ActionItem): Promise<void> {
    let completion: Promise<void>;
    try {
      completion = Promise.resolve(
        this.cb.onActionReady(item.messageId, item, this.lifecycleAbortController.signal),
      );
    } catch (error) {
      this.reportActionError(item, error);
      completion = Promise.resolve();
    }

    const trackedCompletion = completion
      .catch((error) => this.reportActionError(item, error))
      .finally(() => {
        if (this._actionCompletion === trackedCompletion) {
          this._actionCompletion = null;
        }
      });
    this._actionCompletion = trackedCompletion;
    return trackedCompletion;
  }

  private reportActionError(item: ActionItem, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.cb.onError(`Action ${item.actionName} failed: ${message}`);
  }
}

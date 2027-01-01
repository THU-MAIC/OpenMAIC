import type {
  ClassroomChatAction as Action,
  ClassroomChatFragment as Fragment,
  ClassroomChatOutcome as Outcome,
  ClassroomChatPosition as Position,
  ClassroomChatSnapshot as Snapshot,
  ClassroomWhiteboardFrame,
  ProgressClassroomChatBody,
} from '@/runtime/contract/generated/sdk';
import { ahead, mergeAction, order, prefix, type Item, type Source, type Edit } from './projection';
import { Utterance, type Speech } from './speech';

export type Board = ClassroomWhiteboardFrame & { frameSeq: number };
export type Spotlight = Extract<Action, { kind: 'spotlight' }>;
export interface Presentation {
  fragments: Fragment[];
  caption?: { agentId: string; messageId: string; text: string };
  position: Position | null;
  board?: Board;
  panelOpen: boolean;
  waiting?: 'publication' | 'confirmation' | 'frame';
  outcome?: Outcome;
  drained: boolean;
}

interface Host {
  speech: Speech;
  control: boolean;
  visible: () => boolean;
  panel: () => boolean | undefined;
  show: (state: Partial<Presentation>) => void;
  spotlight: (action: Spotlight) => void;
  finish: (outcome?: Outcome) => void;
  progress: (
    position: Position | null,
    frame?: ProgressClassroomChatBody['frame'],
    keepalive?: boolean,
  ) => Promise<void>;
  publish: (source: Source) => Promise<number>;
  frame: (frameSeq: number) => Promise<ClassroomWhiteboardFrame>;
  fail: (error: unknown) => void;
}

function isBoard(item: Item) {
  return (
    'kind' in item &&
    (item.kind === 'whiteboard_base' || (item.kind === 'whiteboard_edit' && item.publication))
  );
}

// The projection may run far ahead of this playhead. Only the playhead starts
// speech, crosses an action, or releases a completion to the UI.
export class Playback {
  private disposed = false;
  private paused = false;
  private blocked = false;
  private busy = false;
  private finished = false;
  private utterance?: Utterance;
  private last?: Source;
  private restore?: Action;
  private restoring = false;
  private board?: Board;
  private ready?: 'displayed' | 'prepared';
  private timer?: ReturnType<typeof setTimeout>;
  private saving?: Promise<void>;
  private panelOpen: boolean;
  private readonly initialSeq: number;
  position: Position | null;

  constructor(
    private turn: Snapshot,
    private host: Host,
    position: Position | null,
    initialSeq: number,
  ) {
    this.position = position;
    this.initialSeq = initialSeq;
    this.panelOpen = host.panel() ?? false;
    const terminal = turn.status === 'stopped' || turn.status === 'interrupted';
    // Restore the board *at* the saved prefix, not the latest shared board.
    this.restore = turn.actions
      ?.filter((a) => isBoard(a) && (terminal || (position && order(a, position) < 0)))
      .sort(order)
      .at(-1);
    this.last = position ?? undefined;
    this.host.show({
      position,
      fragments: prefix(turn.fragments, position),
      panelOpen: this.panelOpen,
    });
  }

  private get held() {
    return this.paused || this.blocked;
  }

  hold(paused: boolean, blocked: boolean, save = true) {
    const wasHeld = this.held;
    const wasPaused = this.paused;
    this.paused = paused;
    this.blocked = blocked;
    if (this.held) {
      this.utterance?.pause();
      if (paused) this.host.speech.pause();
      else if (wasPaused) this.host.speech.resume();
      if (!wasHeld && save) void this.checkpoint().catch(this.host.fail);
    } else if (wasHeld) {
      this.host.speech.resume();
      this.utterance?.resume();
    }
    this.advance();
  }

  panel(open: boolean) {
    this.panelOpen = open;
    this.ready = undefined;
    // A callback from the previous mounting of the same frame is stale too.
    if (this.board) this.board = { ...this.board };
    this.host.show({ panelOpen: open, board: this.board });
  }

  // The host must attest media readiness, and actual presentation for an
  // open board. Neither a download nor a React mount is that signal.
  presented(board: Board, evidence: { mediaReady: boolean; painted: boolean; clearing: boolean }) {
    if (this.disposed || board !== this.board) return;
    this.ready = undefined;
    if (!this.host.visible() || evidence.clearing || !evidence.mediaReady) return;
    if (this.panelOpen && evidence.painted) this.ready = 'displayed';
    else if (!this.panelOpen && this.host.panel() === false) this.ready = 'prepared';
    else return;
    this.advance();
  }

  hidden() {
    this.ready = undefined;
  }

  async checkpoint(keepalive = false): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.saving) await this.saving;
    if (this.disposed || !this.host.control || !ahead(this.position, this.turn.position)) return;
    if (this.saving) return this.checkpoint(keepalive);
    const position = this.position;
    // Keep a failed write attached to this player. While a course save
    // defers error handling, pagehide and timers must join that same write.
    // Explicit retry uses the original command and installs a new player.
    this.saving = this.host.progress(position, undefined, keepalive).then(() => {
      if (ahead(position, this.turn.position)) this.turn.position = position;
      this.saving = undefined;
    });
    return this.saving;
  }

  private reveal = (position: Position, text: string) => {
    if (this.disposed || this.held) return;
    this.position = position;
    const { messageId, agentId } = this.utterance!.first;
    this.host.show({
      position,
      fragments: prefix(this.turn.fragments, position),
      caption: { agentId, messageId, text },
    });
    if (this.host.control && !this.timer) {
      this.timer = setTimeout(() => void this.checkpoint().catch(this.host.fail), 2000);
    }
  };

  private run(task: Promise<void>) {
    this.busy = true;
    void task.then(() => {
      this.busy = false;
      this.advance();
    }, this.host.fail);
  }

  advance() {
    if (this.disposed || this.busy || this.finished || this.utterance?.sealed) return;
    if (this.turn.status === 'interrupted' && this.saving) return;
    // Restoring an already committed frame does not advance the playhead.
    if (this.restore) {
      const action = this.restore;
      this.restore = undefined;
      if (action.kind === 'whiteboard_edit') {
        if (this.host.panel() !== false) this.panel(true);
        this.restoring = true;
      }
      this.run(this.load(action));
      return;
    }
    if (this.held || this.turn.status === 'stopped' || this.turn.status === 'interrupted') return;
    if (this.restoring) {
      if (!this.ready || !this.host.visible()) {
        this.host.show({ waiting: 'frame' });
        return;
      }
      this.restoring = false;
      this.host.show({ waiting: undefined });
    }
    const items: Item[] = [...this.turn.fragments, ...(this.turn.actions ?? [])].sort(order);
    for (const item of items) {
      const relative = this.last ? order(item, this.last) : 1;
      if (relative < 0) continue;
      if ('text' in item) {
        const offset = relative === 0 ? (this.position?.offset ?? 0) : 0;
        if (relative === 0 && this.utterance) continue;
        if (offset >= item.text.length) continue;
        const previous = this.utterance?.first;
        if (
          previous &&
          (previous.agentId !== item.agentId || previous.messageId !== item.messageId)
        ) {
          this.utterance!.seal();
          return;
        }
        this.utterance ??= new Utterance(item, this.host.speech, this.reveal, () => {
          this.utterance = undefined;
          this.host.show({ caption: undefined });
          this.advance();
        });
        this.utterance.append(item, offset);
        this.last = item;
        continue;
      }
      if (relative === 0) continue;
      if (this.utterance) {
        this.utterance.seal();
        return;
      }
      if (this.host.control && (this.saving || ahead(this.position, this.turn.position))) {
        this.run(this.checkpoint());
        return;
      }
      if (item.kind === 'whiteboard_edit') {
        if (!this.edit(item)) return;
      } else if (item.kind === 'whiteboard_base') {
        this.last = item;
        this.run(this.load(item));
        return;
      } else if (item.seq > this.initialSeq) {
        if (item.kind === 'spotlight') this.host.spotlight(item);
        else if (this.host.panel() === undefined) this.panel(item.effect === 'open');
      }
      this.last = item;
    }
    if (this.turn.status !== 'generated') return;
    if (this.utterance) {
      this.utterance.seal();
      return;
    }
    if (this.saving || (this.host.control && ahead(this.position, this.turn.position))) {
      this.run(this.checkpoint());
      return;
    }
    this.finished = true;
    this.host.finish(this.turn.outcome);
  }

  private edit(item: Edit): boolean {
    const publication = item.publication;
    if (!publication) {
      this.host.show({ waiting: 'publication' });
      if (this.host.control) {
        const { seq, event } = item;
        this.run(
          this.host.publish({ seq, event }).then((publicationSeq) => {
            mergeAction(this.turn.actions!, { ...item, publication: { publicationSeq } });
          }),
        );
      }
      return false;
    }
    if (this.board?.frameSeq !== publication.publicationSeq) {
      if (this.host.panel() !== false) this.panel(true);
      this.run(this.load(item));
      return false;
    }
    if (!this.ready || !this.host.visible()) {
      this.host.show({ waiting: 'frame' });
      return false;
    }
    if (!publication.confirmation) {
      this.host.show({ waiting: 'confirmation' });
      if (this.host.control) {
        const frame = {
          publicationSeq: publication.publicationSeq,
          digest: this.board.digest,
          kind: this.ready,
        };
        this.run(
          this.host.progress(this.turn.position, frame).then(() => {
            mergeAction(this.turn.actions!, {
              ...item,
              publication: { ...publication, confirmation: frame.kind },
            });
          }),
        );
      }
      return false;
    }
    this.host.show({ waiting: undefined });
    return true;
  }

  private async load(action: Action) {
    const frameSeq =
      action.kind === 'whiteboard_edit' ? action.publication!.publicationSeq : action.seq;
    const frame = await this.host.frame(frameSeq);
    if (this.disposed) return;
    const base = action.kind === 'whiteboard_base';
    if (
      frame.kind !== (base ? 'base' : 'publication') ||
      (!base && !frame.whiteboard) ||
      (frame.whiteboard && !Array.isArray(frame.whiteboard.elements))
    )
      throw new Error('Invalid classroom frame');
    this.board = { ...frame, frameSeq };
    this.ready = undefined;
    this.host.show({ board: this.board });
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.utterance?.dispose();
    this.host.speech.cleanup();
  }
}

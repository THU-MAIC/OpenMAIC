import {
  RuntimeApiError,
  type RuntimeClient,
  type ClassroomChatSelection as Selection,
  type ClassroomChatSnapshot as Snapshot,
  type ClassroomChatOutcome as Outcome,
  type CommandReceipt,
  type RequestOptions,
  type StartClassroomChatBody,
} from '@/runtime/contract/generated/sdk';
import { newCommandId } from '@/lib/utils/command-id';
import { requestDeadline } from '@/lib/utils/runtime-command';
import { applyChange, ahead, clip, prefix, readEarlierTurns, type Source } from './projection';
import { Playback, type Presentation, type Spotlight } from './playback';
import { follow } from './events';
import type { Speech } from './speech';

// All sequences here belong to the chat, never the shared whiteboard log.
// An unresolved source may already have committed even after HTTP cancellation.
export interface BoardRelease {
  ownerId: string;
  courseId: string;
  id: string;
  turnSeq: number;
  frame?: Presentation['board'];
  publications: (Source & { publicationSeq: number })[];
  unresolved?: Source;
}

export interface ChatHost {
  onBoardRelease?: (release: BoardRelease) => void;
  speech: Speech;
  visible: () => boolean;
  // Resolve against the current scene at execution time, not an old selection.
  hasTarget: (sceneId: string, elementId: string) => boolean;
  spotlight: (action: Spotlight | null) => void;
  onOutcome?: (outcome: Outcome) => void;
  onSoftClose?: () => void;
}

export interface ChatView extends Presentation {
  id?: string;
  turnSeq?: number;
  status?: Snapshot['status'];
  topic?:
    | { kind: 'question'; question: string }
    | { kind: 'discussion'; sceneId: string; discussionActionId: string };
  controller: boolean;
  paused: boolean;
  audioBlocked: boolean;
  busy: boolean;
  issue?: string;
  retryable: boolean;
  draft?: string;
  // Preserve the learner's cutoff while a conflict snapshot reports the saved one.
  frozenPosition?: Presentation['position'];
}

type Command = {
  id?: string;
  send: (key: string, options: RequestOptions) => Promise<CommandReceipt>;
  key: string;
  grant?: 'start' | 'ask' | 'resume';
  controlSeq?: number;
};

function selectionBody({ sceneId, agents, language }: Selection): Selection {
  return { sceneId, agents: agents.map(({ source, id }) => ({ source, id })), language };
}

function empty(): ChatView {
  return {
    fragments: [],
    position: null,
    panelOpen: false,
    controller: false,
    paused: false,
    audioBlocked: false,
    busy: false,
    retryable: false,
    drained: false,
  };
}

function token() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function failure(error: unknown) {
  if (!(error instanceof RuntimeApiError)) return 'unavailable';
  if (error.code === 'RUN_STATE_CONFLICT') {
    if (error.reason === 'board_base_changed' || error.reason === 'stale_control')
      return error.reason;
    return 'conflict';
  }
  return error.code;
}

// One instance per authenticated page/course. The token and outstanding
// commands never enter the view, V1 sessions, browser storage or a URL.
export class NativeChat {
  private readonly controllerToken = token();
  private scope = new AbortController();
  private active = new AbortController();
  private turn?: Snapshot;
  private player?: Playback;
  private manualPanel?: boolean;
  private pending?: Command;
  private expected?: number;
  private cutoff?: { waitingForControl: boolean; playbackFailure?: { error: unknown } };
  private publication?: { source: Source; command: Command };
  private lastBoard?: Presentation['board'];
  private taking?: Promise<void>;
  private softClose?: ReturnType<typeof setTimeout>;
  private ending?: { source: string; deadline: number };
  private state = empty();
  private listeners = new Set<() => void>();

  constructor(
    private client: RuntimeClient,
    private courseId: string,
    readonly ownerId: string,
  ) {}

  private host!: ChatHost;
  bind(host: ChatHost) {
    this.host = host;
  }

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private show = (patch: Partial<ChatView>) => {
    if (patch.board) this.lastBoard = patch.board;
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((listener) => listener());
  };

  async list(cursor?: string) {
    const { signal } = this.scope;
    const result = await this.client.listClassroomChats(
      { courseId: this.courseId, cursor },
      { signal },
    );
    signal.throwIfAborted();
    return result;
  }

  async history() {
    const { signal } = this.active;
    if (!this.turn) return [];
    const result = await readEarlierTurns(this.client, this.turn, signal);
    signal.throwIfAborted();
    return result;
  }

  // Keep the exact frame across EOF, local completion and same-turn refreshes.
  // The host decides when the surface actually exits and reconciles via
  // snapshot/history before replacing this frame with the shared board.
  private releaseBoard() {
    const turn = this.turn;
    const frame = this.lastBoard;
    const unresolved = this.publication?.source;
    this.lastBoard = undefined;
    this.publication = undefined;
    if (!turn) return;
    const publications = (turn.actions ?? []).flatMap((a) =>
      a.kind === 'whiteboard_edit' && a.publication
        ? [{ seq: a.seq, event: a.event, publicationSeq: a.publication.publicationSeq }]
        : [],
    );
    if (!frame && !unresolved && !publications.length) return;
    this.host.onBoardRelease?.({
      ownerId: this.ownerId,
      courseId: this.courseId,
      id: turn.id,
      turnSeq: turn.turnSeq,
      frame,
      publications,
      unresolved: publications.some(
        (p) => p.seq === unresolved?.seq && p.event === unresolved.event,
      )
        ? undefined
        : unresolved,
    });
  }

  private detach() {
    // A takeover replaces both the reader and the playback instance.
    // Its queued cutoff belongs to the accepted turn, not the old reader.
    if (!this.cutoff?.waitingForControl) this.cutoff = undefined;
    this.active.abort();
    this.active = new AbortController();
    this.player?.dispose();
    this.player = undefined;
    this.host.spotlight(null);
    clearTimeout(this.softClose);
    this.pending = undefined;
    return this.active.signal;
  }

  mount() {
    if (this.scope.signal.aborted) this.scope = new AbortController();
  }

  visible() {
    if (this.cutoff) return;
    if (!this.state.controller && this.turn && this.turn.status !== 'running') void this.refresh();
    else this.player?.advance();
  }

  hidden() {
    this.player?.hidden();
  }

  leave() {
    this.cutoff = undefined;
    this.detach();
    this.taking = undefined;
    this.releaseBoard();
    this.expected = undefined;
    this.turn = undefined;
    this.state = empty();
    this.show({});
  }

  dispose() {
    this.scope.abort();
    this.leave();
    this.active.abort();
    this.ending = undefined;
    this.state = empty();
    this.listeners.clear();
  }

  private finish(outcome?: Outcome) {
    this.show({ outcome, drained: true });
    if (!outcome) return;
    const source = [this.turn!.id, this.turn!.turnSeq, outcome.seq, outcome.event].join(':');
    if (this.ending?.source !== source) {
      this.ending = { source, deadline: Date.now() + 15000 };
      this.host.onOutcome?.(outcome);
    }
    if (outcome.kind === 'soft_close' && this.ending.deadline && this.state.controller) {
      const ending = this.ending;
      this.softClose = setTimeout(
        () => {
          if (this.ending !== ending || !this.state.controller) return;
          ending.deadline = 0;
          this.host.onSoftClose?.();
        },
        Math.max(0, ending.deadline - Date.now()),
      );
    }
  }

  private control(turn: Snapshot) {
    const { turnSeq, controlSeq } = turn;
    return { turnSeq, controlSeq, controllerToken: this.controllerToken };
  }

  private async send(command: Command, signal: AbortSignal, keepalive = false) {
    signal.throwIfAborted();
    const deadline = requestDeadline();
    let receipt: CommandReceipt;
    try {
      receipt = await command.send(command.key, {
        signal: keepalive ? deadline : AbortSignal.any([signal, deadline]),
        keepalive,
      });
    } catch (error) {
      if (
        !signal.aborted &&
        (!(error instanceof RuntimeApiError) || error.status >= 500 || error.status === 404)
      ) {
        this.pending = command;
      } else if (
        !signal.aborted &&
        this.publication?.command === command &&
        failure(error) !== 'conflict'
      ) {
        // A generic conflict still needs reconciliation. Only retire this
        // particular publication on a definite refusal.
        this.publication = undefined;
      }
      throw error;
    }
    signal.throwIfAborted();
    if (
      receipt.idempotencyKey !== command.key ||
      receipt.resource.type !== 'classroom_chat' ||
      (command.id && command.id !== receipt.resource.id)
    )
      throw new Error('Unexpected classroom receipt');
    return receipt;
  }

  private playbackFailed(signal: AbortSignal, error: unknown) {
    if (signal.aborted) return;
    // An in-flight playback write can fail while the course save is pending.
    // A successful replacement supersedes that write. Access or control
    // failures, however, must invalidate the question immediately.
    if (
      this.cutoff &&
      !this.cutoff.waitingForControl &&
      (!(error instanceof RuntimeApiError) ||
        error.status >= 500 ||
        failure(error) === 'board_base_changed')
    ) {
      this.cutoff.playbackFailure = { error };
      return;
    }
    return this.failed(signal, error);
  }

  private async failed(signal: AbortSignal, error: unknown, reconcile = true) {
    if (signal.aborted) return;
    const issue = failure(error);
    const pending = this.pending;
    const turn = this.turn;
    const control = this.expected;
    const inaccessible = error instanceof RuntimeApiError && [401, 403, 404].includes(error.status);
    this.detach();
    this.pending = pending;
    if (inaccessible) {
      this.publication = undefined;
      this.lastBoard = undefined;
      this.expected = undefined;
      this.turn = undefined;
      this.show({
        ...empty(),
        id: undefined,
        topic: undefined,
        board: undefined,
        status: undefined,
        turnSeq: undefined,
        caption: undefined,
        outcome: undefined,
        waiting: undefined,
        issue,
        retryable: !!pending,
      });
      return;
    }
    this.show({
      issue,
      retryable: !!pending,
      busy: false,
      caption: undefined,
      outcome: undefined,
      frozenPosition: this.state.position,
    });
    if (reconcile && turn && (issue === 'stale_control' || issue === 'conflict')) {
      await this.attach(turn.id, issue === 'stale_control' ? undefined : control, undefined, issue);
    }
  }

  private watch(turn: Snapshot, signal: AbortSignal) {
    if (turn.status !== 'running') return;
    const reload = () => {
      void this.refresh();
    };
    const advance = () => {
      if (turn.status === 'stopped') {
        clip(turn, turn.position);
        this.install(turn, this.detach(), false);
      } else if (turn.status === 'interrupted') {
        // A continuous interrupt advances the version but preserves the owner.
        const controller = this.state.controller;
        const visible = controller ? this.state.position : turn.position;
        this.install(turn, this.detach(), controller, visible);
      } else {
        this.show({ status: turn.status });
        this.player?.advance();
      }
    };
    void follow(
      this.client,
      turn,
      signal,
      (change) => {
        if (change.type === 'turn_started' || change.turnSeq !== turn.turnSeq) {
          void this.attach(turn.id);
          return;
        }
        const interrupted = turn.status === 'running' && change.status === 'interrupted';
        const changed = change.controlSeq !== turn.controlSeq;
        if (changed && !interrupted && change.status !== 'stopped') {
          void this.attach(turn.id);
          return;
        }
        applyChange(turn, change);
        if (change.phase === 'live') advance();
      },
      advance,
      reload,
    ).catch((error) => this.failed(signal, error));
  }

  private install(
    turn: Snapshot,
    signal: AbortSignal,
    controller: boolean,
    position = turn.position,
    initialSeq = turn.seq,
    issue?: string,
  ) {
    if (this.turn && (this.turn.id !== turn.id || this.turn.turnSeq !== turn.turnSeq))
      this.releaseBoard();
    // A refresh can abort delivery while the transaction is still running.
    // If the authoritative snapshot has not settled that intent, keep its key.
    if (this.publication) {
      const { source, command } = this.publication;
      const published = turn.actions?.some(
        (a) =>
          a.kind === 'whiteboard_edit' &&
          a.publication &&
          a.seq === source.seq &&
          a.event === source.event,
      );
      if (
        published ||
        !controller ||
        turn.controlSeq !== command.controlSeq ||
        turn.status === 'interrupted'
      ) {
        this.publication = undefined;
      } else if (!issue) {
        issue = 'publication_unknown';
        this.pending = command;
      }
    }
    this.turn = turn;
    this.expected = controller ? turn.controlSeq : undefined;
    const { id, status, turnSeq } = turn;
    const topic =
      turn.kind === 'question'
        ? { kind: turn.kind, question: turn.question }
        : { kind: turn.kind, sceneId: turn.sceneId, discussionActionId: turn.discussionActionId };
    this.show({
      id,
      turnSeq,
      status,
      topic,
      controller,
      position,
      busy: false,
      retryable: !!this.pending,
      issue,
      fragments: prefix(turn.fragments, position),
      waiting: undefined,
      caption: undefined,
      board: undefined,
      audioBlocked: false,
      drained: false,
      outcome: undefined,
    });
    if (issue) return;
    this.show({ frozenPosition: undefined });
    const control = this.control(turn);
    this.player = new Playback(
      turn,
      {
        control: controller,
        speech: {
          handleSegmentSealed: (...args) => this.host.speech.handleSegmentSealed(...args),
          shouldHold: (...args) => this.host.speech.shouldHold(...args),
          cleanup: () => this.host.speech.cleanup(),
          pause: () => this.host.speech.pause(),
          resume: () => this.host.speech.resume(),
        },
        visible: this.host.visible,
        panel: () => this.manualPanel,
        show: this.show,
        spotlight: (action) => {
          if (this.host.hasTarget(action.sceneId, action.elementId)) this.host.spotlight(action);
        },
        finish: (outcome) => this.finish(outcome),
        fail: (error) => this.playbackFailed(signal, error),
        progress: async (position, frame, keepalive) => {
          const body = { ...control, position, frame };
          await this.send(
            {
              id,
              controlSeq: control.controlSeq,
              key: newCommandId('progress'),
              send: (idempotencyKey, options) =>
                this.client.progressClassroomChat({ id, idempotencyKey, body }, options),
            },
            signal,
            keepalive,
          );
        },
        publish: async (source) => {
          const body = { ...control, source };
          const command: Command = {
            id,
            controlSeq: control.controlSeq,
            key: newCommandId('publish'),
            send: (idempotencyKey, options) =>
              this.client.publishClassroomWhiteboard({ id, idempotencyKey, body }, options),
          };
          this.publication = { source, command };
          const receipt = await this.send(command, signal);
          signal.throwIfAborted();
          return receipt.seq;
        },
        frame: (frameSeq) =>
          this.client.getClassroomWhiteboardFrame({ id, frameSeq: String(frameSeq) }, { signal }),
      },
      position,
      initialSeq,
    );
    // A failed restore must not cancel the interrupted turn's only copy of
    // the visible prefix. Settle its checkpoint before starting the frame read.
    if (controller && status === 'interrupted' && ahead(position, turn.position)) {
      void this.saveInterrupted().then((saved) => {
        if (saved && !signal.aborted) this.player?.hold(this.state.paused, false, false);
      });
    } else this.player.hold(this.state.paused, false, false);
    this.watch(turn, signal);
  }

  private async attach(
    id: string,
    expected?: number,
    fresh?: number,
    issue?: string,
    leading = false,
  ) {
    const old = this.turn;
    const visible = this.state.position;
    const signal = this.detach();
    this.expected = expected;
    this.show({ id, busy: true, controller: false, retryable: false });
    try {
      const turn = await this.client.getClassroomChatSnapshot({ id }, { signal });
      if (signal.aborted) return;
      if (turn.courseId !== this.courseId || turn.id !== id) throw new Error('Wrong classroom');
      const controller = turn.status !== 'stopped' && expected === turn.controlSeq;
      const sameExecution =
        old?.id === id &&
        old.turnSeq === turn.turnSeq &&
        old.status !== 'interrupted' &&
        (turn.status === 'running' || turn.status === 'generated');
      // The public stream has no execution id. A continuation keeps turnSeq
      // but can remove or clip the fragment that the old page had reached.
      const keep =
        leading &&
        controller &&
        sameExecution &&
        visible &&
        ahead(visible, turn.position) &&
        turn.fragments.some(
          (f) =>
            f.seq === visible.seq && f.event === visible.event && f.text.length >= visible.offset,
        );
      this.install(
        turn,
        signal,
        controller,
        keep ? visible : turn.position,
        controller ? fresh : undefined,
        issue,
      );
    } catch (error) {
      await this.failed(signal, error, false);
    }
  }

  open(id: string) {
    if (this.scope.signal.aborted) return;
    this.leave();
    return this.attach(id);
  }

  async refresh() {
    const id = this.state.id;
    if (!id || this.state.busy || this.pending) return;
    // Replacing the reader aborts its writes. Wait for the visible cutoff
    // before reading a snapshot that could otherwise roll back this turn.
    if (
      this.turn?.status === 'interrupted' &&
      this.state.controller &&
      this.player &&
      ahead(this.state.position, this.turn.position)
    ) {
      const { signal } = this.active;
      if (!(await this.saveInterrupted()) || signal.aborted || this.taking || this.cutoff) return;
    }
    return this.attach(
      id,
      this.expected,
      undefined,
      this.state.issue === 'board_base_changed' ? 'board_base_changed' : undefined,
      true,
    );
  }

  private async transition(command: Command) {
    const signal = this.detach();
    this.show({
      busy: true,
      issue: undefined,
      retryable: false,
      outcome: undefined,
      caption: undefined,
      waiting: undefined,
    });
    try {
      const receipt = await this.send(command, signal);
      if (signal.aborted) return;
      const resume = command.grant === 'resume';
      const fresh = command.grant && (!resume || this.turn?.status === 'interrupted');
      if (command.grant === 'start' || command.grant === 'ask') this.show({ draft: undefined });
      await this.attach(
        receipt.resource.id,
        command.grant ? receipt.seq : command.controlSeq,
        fresh ? receipt.seq : undefined,
        undefined,
        // A retried playback write can acknowledge less than the learner saw.
        resume || command.controlSeq !== undefined,
      );
    } catch (error) {
      await this.failed(signal, error);
    }
  }

  start(
    input:
      | { kind: 'question'; question: string; selection: Selection }
      | { kind: 'discussion'; selection: Selection & { discussionActionId: string } },
  ) {
    if (this.scope.signal.aborted || this.state.busy || this.pending) return;
    const body: StartClassroomChatBody = {
      ...(input.kind === 'question'
        ? { kind: input.kind, question: input.question, selection: selectionBody(input.selection) }
        : {
            kind: input.kind,
            selection: {
              ...selectionBody(input.selection),
              discussionActionId: input.selection.discussionActionId,
            },
          }),
      courseId: this.courseId,
      controllerToken: this.controllerToken,
    };
    this.leave();
    this.show({ draft: input.kind === 'question' ? input.question : undefined });
    return this.transition({
      key: newCommandId('start'),
      grant: 'start',
      send: (idempotencyKey, options) =>
        this.client.startClassroomChat({ body, idempotencyKey }, options),
    });
  }

  retry() {
    if (this.pending && !this.state.busy && !this.cutoff) return this.transition(this.pending);
  }

  private async saveInterrupted() {
    const { signal } = this.active;
    try {
      await this.player?.checkpoint();
      return true;
    } catch (error) {
      await this.playbackFailed(signal, error);
      return false;
    }
  }

  takeControl() {
    if (
      this.cutoff ||
      this.state.busy ||
      this.pending ||
      this.state.issue === 'board_base_changed' ||
      !this.turn ||
      this.turn.status === 'stopped' ||
      this.taking
    )
      return;
    const turn = this.turn;
    const { signal } = this.active;
    const resume = async () => {
      if (turn.status === 'interrupted' && this.state.controller) {
        if (!(await this.saveInterrupted()) || ahead(this.state.position, turn.position)) return;
      }
      if (signal.aborted) return;
      const { id } = turn;
      const body = this.control(turn);
      await this.transition({
        id,
        key: newCommandId('resume'),
        grant: 'resume',
        send: (idempotencyKey, options) =>
          this.client.resumeClassroomChat({ id, body, idempotencyKey }, options),
      });
    };
    const taking = resume().finally(() => {
      if (this.taking === taking) this.taking = undefined;
    });
    this.taking = taking;
    return this.taking;
  }

  stop() {
    return this.cut();
  }
  // Only use the gate for a relevant course save. The host owns its deadline
  // and checks the scene/selection before returning true. No queued retry.
  ask(
    question: string,
    selection: Selection,
    beforeSend?: (signal: AbortSignal) => Promise<boolean>,
  ) {
    return this.cut({ question, selection: selectionBody(selection) }, beforeSend);
  }

  private async cut(
    next?: { question: string; selection: Selection },
    beforeSend?: (signal: AbortSignal) => Promise<boolean>,
  ) {
    const turn = this.turn;
    const taking = this.taking;
    // Pending publication/progress does not replace the turn. Only a stop
    // can supersede a question already waiting for control or a course save.
    if (
      !turn ||
      (next && this.cutoff) ||
      (this.pending && this.pending.controlSeq === undefined) ||
      (!taking &&
        (this.state.busy ||
          (!this.state.controller && !(next && ['interrupted', 'stopped'].includes(turn.status)))))
    )
      return;

    const intent = { waitingForControl: !!taking };
    this.cutoff = intent;
    clearTimeout(this.softClose);
    this.show({ paused: true, outcome: undefined, ...(next && { draft: next.question }) });
    this.player?.hold(true, this.state.audioBlocked, false);
    try {
      if (taking) {
        await taking;
        if (
          this.cutoff !== intent ||
          !this.state.controller ||
          this.state.issue ||
          this.turn?.id !== turn.id ||
          this.turn.turnSeq !== turn.turnSeq
        )
          return;
        intent.waitingForControl = false;
      }
      const current = this.turn!;
      if (beforeSend && !(await this.confirmSave(current, beforeSend))) return;
      if (this.cutoff !== intent) return;
      return this.submitCut(current, next);
    } finally {
      if (this.cutoff === intent) this.cutoff = undefined;
    }
  }

  private async confirmSave(turn: Snapshot, beforeSend: (signal: AbortSignal) => Promise<boolean>) {
    const { signal } = this.active;
    const { id, turnSeq, controlSeq } = turn;
    let saved = false;
    try {
      saved = await beforeSend(signal);
    } catch {
      // Failure and timeout both leave the draft frozen for an explicit decision.
    }
    if (signal.aborted) return false;
    if (!saved) {
      const failure = this.cutoff?.playbackFailure;
      if (failure) {
        await this.failed(signal, failure.error);
        return false;
      }
      this.show({ issue: 'not_sent' });
      return false;
    }
    try {
      // EOF may have hidden a takeover from this page.
      const latest = await this.client.getClassroomChatSnapshot({ id }, { signal });
      if (signal.aborted) return false;
      if (
        latest.id === id &&
        latest.courseId === this.courseId &&
        latest.turnSeq === turnSeq &&
        latest.controlSeq === controlSeq
      )
        return true;
      await this.attach(id, undefined, undefined, 'conflict');
    } catch (error) {
      // A transient recheck failure must not abort the only write of the
      // interrupted prefix. Access failures still detach immediately.
      if (
        !signal.aborted &&
        turn.status === 'interrupted' &&
        (!(error instanceof RuntimeApiError) || error.status >= 500)
      )
        await this.saveInterrupted();
      await this.failed(signal, error);
    }
    return false;
  }

  private submitCut(current: Snapshot, next?: { question: string; selection: Selection }) {
    const { id } = current;
    const position =
      this.state.controller && ahead(this.state.position, current.position)
        ? this.state.position
        : current.position;
    const body = { ...this.control(current), position };
    if (next) this.show({ paused: false });
    return this.transition(
      next
        ? {
            id,
            key: newCommandId('ask'),
            grant: 'ask',
            send: (idempotencyKey, options) =>
              this.client.askClassroomChat(
                { id, idempotencyKey, body: { ...body, ...next } },
                options,
              ),
          }
        : {
            id,
            key: newCommandId('stop'),
            send: (idempotencyKey, options) =>
              this.client.stopClassroomChat({ id, idempotencyKey, body }, options),
          },
    );
  }

  pause(paused: boolean) {
    if (this.cutoff && !paused) return;
    if (!paused && this.state.issue === 'not_sent' && this.state.drained)
      this.finish(this.turn?.outcome);
    this.show({ paused, issue: this.state.issue === 'not_sent' ? undefined : this.state.issue });
    this.player?.hold(paused, this.state.audioBlocked);
  }
  audioBlocked(blocked: boolean) {
    this.show({ audioBlocked: blocked });
    this.player?.hold(this.state.paused, blocked);
  }
  setPanel(open: boolean) {
    this.manualPanel = open;
    this.player?.panel(open);
  }
  presented(...args: Parameters<Playback['presented']>) {
    this.player?.presented(...args);
  }
  pageHide() {
    const { signal } = this.active;
    void this.player?.checkpoint(true).catch((error) => this.playbackFailed(signal, error));
  }
}

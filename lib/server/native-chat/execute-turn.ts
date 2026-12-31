import { randomUUID } from 'node:crypto';
import { getAgentToolAttemptKey } from '@/lib/agent/runtime/tool-observer';
import { runPiDirectorLoop } from '@/lib/chat/pi/director-loop';
import {
  hasNativeWhiteboardAction,
  RehearsalTooLarge,
} from '@/lib/chat/pi/tools/native-whiteboard';
import { abortable } from '@/lib/server/agent-runtime/abortable';
import type { StatelessChatRequest } from '@/lib/types/chat';
import type { FoldedWhiteboardRuntimeState } from '@/lib/whiteboard/runtime/types';
import { sha256Canonical } from '@/lib/whiteboard/runtime/validate';
import { createWhiteboardRehearsal } from './whiteboard-rehearsal';
import { attemptEvent, type TurnEvent } from './events';

type DirectorOptions = Parameters<typeof runPiDirectorLoop>[0];

// Prepared by the server for one already accepted turn. No request or reader lifetime.
export type PreparedTurn = Pick<
  DirectorOptions,
  | 'nativeWebSearchConfig'
  | 'nativeWebFetch'
  | 'enableNativeChildSpotlight'
  | 'currentQuestionId'
  | 'languageModel'
  | 'thinkingConfig'
  | 'confirmedSummary'
  | 'contextWindow'
  | 'maxOutputTokens'
  | 'supportsToolImages'
> &
  Pick<StatelessChatRequest, 'storeState' | 'messages'> & {
    agents: DirectorOptions['agentConfigs'];
    whiteboard?: {
      stageId: string;
      sessionId: string;
      base: FoldedWhiteboardRuntimeState;
      basePin: string | null;
      preview?: DirectorOptions['whiteboardPreview'];
    };
    session: Pick<
      StatelessChatRequest['config'],
      'sessionType' | 'discussionTopic' | 'discussionPrompt' | 'triggerAgentId'
    >;
  };

function directorInput(turn: PreparedTurn): StatelessChatRequest {
  if (
    !turn.whiteboard &&
    turn.agents.some((agent) => hasNativeWhiteboardAction(agent.allowedActions))
  ) {
    throw new Error('Whiteboard execution requires staged publication');
  }
  return {
    messages: turn.messages.map((m) =>
      m.role === 'assistant' && m.metadata?.agentId
        ? {
            ...m,
            parts: [
              { type: 'text', text: 'Speaker ' + JSON.stringify(m.metadata.agentId) + ':' },
              ...m.parts,
            ],
          }
        : m,
    ),
    storeState: turn.storeState,
    config: {
      ...turn.session,
      agentIds: turn.agents.map((agent) => agent.id),
    },
  };
}

// One group is one record. The writer owns the conditional append and reconciliation
// at the attempted position. It must check instance, turn and executor even on late writes.
export interface OutputGroup {
  id: string;
  events: readonly TurnEvent[];
}

type WriteResult =
  | { status: 'committed'; seq: number }
  | { status: 'conflict' | 'revoked' | 'busy' | 'unknown' };

export interface TurnExecution {
  acceptedSeq: number;
  /** Explicit stop, revocation or process shutdown. Never a subscriber signal. */
  stop: AbortSignal;
  timeoutMs: number;
  append: (group: OutputGroup, signal: AbortSignal) => Promise<WriteResult>;
}

const GROUP_BYTES = 32 * 1024;
const FLUSH_MS = 150;

/** Resolves only after the generation marker commits. Playback may still be pending. */
export async function executeNativeTurn(turn: PreparedTurn, execution: TurnExecution) {
  const body = directorInput(turn);
  const { acceptedSeq, stop, timeoutMs, append } = execution;
  if (
    !Number.isSafeInteger(acceptedSeq) ||
    acceptedSeq < 0 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2147483647
  ) {
    throw new RangeError('Invalid execution bounds');
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, stop]);
  signal.throwIfAborted();
  const deadline = setTimeout(
    () => controller.abort(new Error('Native turn timed out')),
    timeoutMs,
  );

  let tail = acceptedSeq;
  let generatedSeq: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: TurnEvent[] = [];
  let bytes = 2;
  let writing = Promise.resolve();
  let queuedBytes = 0;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!pending.length || signal.aborted) return writing;
    const events = pending;
    const size = bytes;
    pending = [];
    bytes = 2;
    queuedBytes += size;
    // Synchronous lifecycle callbacks cannot await backpressure.
    if (queuedBytes > GROUP_BYTES * 2) {
      controller.abort(new Error('Native output queue full'));
      return writing;
    }
    writing = writing
      .then(async () => {
        signal.throwIfAborted();
        const group = { id: randomUUID(), events };
        const result = await append(group, signal);
        // Reconciliation belongs to the writer. Never retry a possibly committed group here.
        if (result.status !== 'committed') throw new Error('Native append: ' + result.status);
        // A playback checkpoint can advance the storage tail without revoking this turn.
        if (!Number.isSafeInteger(result.seq) || result.seq <= tail)
          throw new Error('Unexpected Native output sequence');
        tail = result.seq;
        if (events.at(-1)?.type === 'generated') generatedSeq = tail;
        queuedBytes -= size;
      })
      .catch((error) => controller.abort(error));
    return writing;
  }

  function collect(event: TurnEvent) {
    signal.throwIfAborted();
    const json = JSON.stringify(event);
    const size = Buffer.byteLength(json) + 1;
    if (size + 2 > GROUP_BYTES) {
      if (event.type === 'whiteboard_edit') throw new RehearsalTooLarge(size - 1, GROUP_BYTES - 3);
      throw new Error('Native event too large');
    }
    if (bytes + size > GROUP_BYTES) flush();
    // Snapshot now, including omission of optional undefined fields.
    pending.push(JSON.parse(json));
    bytes += size;
    timer ??= setTimeout(flush, FLUSH_MS);
  }

  function observe(event: Parameters<typeof attemptEvent>[0]) {
    if (signal.aborted) return;
    try {
      collect(attemptEvent(event, !!turn.whiteboard));
    } catch (error) {
      controller.abort(error);
    }
  }

  let cue: Extract<TurnEvent, { type: 'generated' }>['cue'];
  const speakers = new Map<string, { agentId: string; offset: number }>();
  const send: DirectorOptions['send'] = async (event) => {
    try {
      signal.throwIfAborted();
      switch (event.type) {
        case 'thinking':
          return;
        case 'whiteboard': {
          const effect = event.data.kind;
          if (!turn.whiteboard || (effect !== 'open' && effect !== 'close'))
            throw new Error('Unexpected whiteboard projection');
          await record({ type: 'whiteboard_panel', attempt: attempt(), effect });
          break;
        }
        case 'error':
          throw new Error('Unsupported Native output: ' + event.type);
        case 'agent_start':
          speakers.set(event.data.messageId, { agentId: event.data.agentId, offset: 0 });
          collect(event);
          await flush();
          break;
        case 'text_delta': {
          const { messageId, content } = event.data;
          if (!messageId) throw new Error('Missing Native message ID');
          const speaker = speakers.get(messageId);
          if (!speaker?.agentId) throw new Error('Missing Native speaker');
          const { agentId, offset } = speaker;
          // UTF-16 offsets are relative to the source message, independent of batching.
          collect({ type: 'text', messageId, agentId, offset, text: content });
          speaker.offset += content.length;
          if (offset === 0) await flush();
          else await writing;
          break;
        }
        case 'action': {
          // Bind the authorized target at dispatch. A reader may attach mid-turn.
          const sceneId = turn.storeState.currentSceneId;
          await record(
            event.data.actionName === 'spotlight' && turn.enableNativeChildSpotlight && sceneId
              ? { ...event, sceneId }
              : event,
          );
          break;
        }
        case 'cue_user': {
          const { fromAgentId, options } = event.data;
          cue = { fromAgentId, options };
          await record(event);
          break;
        }
        case 'done':
          // A reconnect can start after the cue. Keep the public facts together
          // on the completion marker, without the prompt or Director trace.
          collect({
            type: 'generated',
            sessionClosed: !!event.data.sessionClosed,
            agentHadContent: event.data.agentHadContent,
            cue: event.data.cueUserReceived ? (cue ?? {}) : undefined,
            endReason: event.data.sessionClosed ? event.data.endReason : undefined,
            teachingAgentFailedOrEmpty: !!event.data.teachingAgentFailedOrEmpty,
          });
          await flush();
          break;
        default:
          collect(event);
          await flush();
      }
      signal.throwIfAborted();
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  };

  function attempt() {
    const key = getAgentToolAttemptKey();
    if (!key) {
      const error = new Error('Missing whiteboard tool attempt');
      controller.abort(error);
      throw error;
    }
    return key;
  }

  // Fence the model on the writer acknowledgement, not the projection.
  async function record(event: TurnEvent) {
    collect(event);
    await flush();
    signal.throwIfAborted();
  }

  try {
    const board = turn.whiteboard;
    if (board) {
      const { sessionId, lastSeq, whiteboard } = board.base;
      await record({
        type: 'whiteboard_base',
        basePin: board.basePin,
        sessionId,
        lastSeq,
        digest: await sha256Canonical(whiteboard),
      });
    }
    const service =
      board &&
      createWhiteboardRehearsal({
        stageId: board.stageId,
        sessionId: board.sessionId,
        base: board.base,
        record: (payload) => record({ type: 'whiteboard_edit', attempt: attempt(), payload }),
      });
    await abortable(
      runPiDirectorLoop({
        body,
        confirmedSummary: turn.confirmedSummary,
        enableNativeChildSpotlight: turn.enableNativeChildSpotlight,
        currentQuestionId: turn.currentQuestionId,
        nativeWebFetch: turn.nativeWebFetch,
        nativeWebSearchConfig: turn.nativeWebSearchConfig,
        agentConfigs: turn.agents,
        languageModel: turn.languageModel,
        thinkingConfig: turn.thinkingConfig,
        maxOutputTokens: turn.maxOutputTokens,
        contextWindow: turn.contextWindow,
        signal,
        abortSignal: signal,
        childRuntimeMode: 'native',
        enableWhiteboardTools: !!service,
        nativeWhiteboardService: service,
        nativeWhiteboardStageId: board?.stageId,
        whiteboardPreview: board?.preview,
        supportsToolImages: turn.supportsToolImages,
        onToolEvent: observe,
        onLifecycleEvent: observe,
        send,
      }),
      signal,
    );
    if (generatedSeq === undefined) throw new Error('Native turn ended without completion');
    return generatedSeq;
  } catch (error) {
    // Stop can race with Director teardown after the terminal group was acknowledged.
    if (generatedSeq !== undefined) return generatedSeq;
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
    controller.abort();
  }
}

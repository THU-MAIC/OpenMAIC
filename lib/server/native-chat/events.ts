import { WHITEBOARD_ACTIONS } from '@/lib/orchestration/registry/types';
import type { Sha256Digest, WhiteboardRuntimePayloadV1 } from '@/lib/whiteboard/runtime/types';
import type {
  AgentLifecycleEvent,
  AgentToolAttemptKey,
  AgentToolEvent,
} from '@/lib/agent/runtime/tool-observer';
import type { StatelessEvent } from '@/lib/types/chat';

// Keep only bounded counters and flags. Even a URL, title, diagnostic or the
// nested child result may contain credentials or material never spoken.
function safeFacts(value: unknown) {
  const d = value as {
    skipped?: boolean;
    sourceCount?: number;
    lines?: number;
    trusted?: { truncated?: boolean };
    dispatchedAction?: boolean;
  } | null;
  if (d?.skipped === true) return { skipped: true };
  const { sourceCount, lines } = d ?? {};
  if (
    sourceCount !== undefined &&
    Number.isInteger(sourceCount) &&
    sourceCount >= 0 &&
    sourceCount <= 8
  )
    return { sourceCount };
  if (lines !== undefined && Number.isSafeInteger(lines) && lines >= 0) return { lines };
  if (typeof d?.trusted?.truncated === 'boolean') return { truncated: d.trusted.truncated };
  if (d?.dispatchedAction === true) return { dispatched: true };
}

export function attemptEvent(event: AgentLifecycleEvent | AgentToolEvent, rehearsing = false) {
  switch (event.type) {
    case 'run_start':
    case 'run_end': {
      const { type, runId, actor, agentId, messageId, parentAttempt } = event;
      return {
        type,
        runId,
        actor,
        agentId,
        messageId,
        parentAttempt,
        outcome: event.type === 'run_end' ? event.outcome : undefined,
      };
    }
    case 'step_end':
      return { type: event.type, stepKey: event.stepKey, toolCallCount: event.toolCallCount };
    case 'tool_end': {
      const { type, stepKey, attemptSeq, toolCallId, outcome, result } = event;
      const facts = safeFacts(result.details);
      return { type, stepKey, attemptSeq, toolCallId, outcome, ...(facts ? { facts } : {}) };
    }
    default: {
      const { type, stepKey, attemptSeq, toolCallId } = event;
      const max =
        event.type === 'tool_start' && event.toolName === 'web_search'
          ? (event.args as { maxResults?: number } | null)?.maxResults
          : undefined;
      const rehearsal =
        rehearsing &&
        type === 'tool_start' &&
        event.actor === 'child' &&
        (event.toolName === 'wb_read' || WHITEBOARD_ACTIONS.includes(event.toolName));
      return {
        type,
        stepKey,
        attemptSeq,
        toolCallId,
        toolName: event.toolName,
        ...(rehearsal ? { rehearsal } : {}),
        ...(max && Number.isInteger(max) && max >= 1 && max <= 8 ? { maxResults: max } : {}),
      };
    }
  }
}

export type TurnEvent =
  | ReturnType<typeof attemptEvent>
  | {
      type: 'whiteboard_base';
      basePin: string | null;
      sessionId: string | null;
      lastSeq: number | null;
      digest: Sha256Digest;
    }
  | { type: 'whiteboard_edit'; attempt: AgentToolAttemptKey; payload: WhiteboardRuntimePayloadV1 }
  | { type: 'whiteboard_panel'; attempt: AgentToolAttemptKey; effect: 'open' | 'close' }
  | Extract<StatelessEvent, { type: 'agent_start' | 'agent_end' | 'cue_user' }>
  | (Extract<StatelessEvent, { type: 'action' }> & { sceneId?: string })
  | { type: 'text'; agentId?: string; messageId: string; offset: number; text: string }
  | {
      type: 'generated';
      sessionClosed: boolean;
      teachingAgentFailedOrEmpty: boolean;
      // Older records predate playback outcomes. An empty cue still invites a reply.
      agentHadContent?: boolean;
      cue?: { fromAgentId?: string; options?: string[] };
      endReason?: string;
    };

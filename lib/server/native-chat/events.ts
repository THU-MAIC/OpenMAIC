import type { AgentLifecycleEvent, AgentToolEvent } from '@/lib/agent/runtime/tool-observer';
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

export function attemptEvent(event: AgentLifecycleEvent | AgentToolEvent) {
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
      return {
        type,
        stepKey,
        attemptSeq,
        toolCallId,
        toolName: event.toolName,
        ...(max && Number.isInteger(max) && max >= 1 && max <= 8 ? { maxResults: max } : {}),
      };
    }
  }
}

export type TurnEvent =
  | ReturnType<typeof attemptEvent>
  | Extract<StatelessEvent, { type: 'agent_start' | 'agent_end' | 'action' | 'cue_user' }>
  | { type: 'text'; agentId?: string; messageId: string; offset: number; text: string }
  | { type: 'generated'; sessionClosed: boolean; teachingAgentFailedOrEmpty: boolean };

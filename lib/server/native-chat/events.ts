import type { AgentLifecycleEvent, AgentToolEvent } from '@/lib/agent/runtime/tool-observer';
import type { StatelessEvent } from '@/lib/types/chat';

// Internal correlation only. Never journal tool arguments, results, diagnostic messages
// or the Director's compaction state as playable output.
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
    default: {
      const { type, stepKey, attemptSeq, toolCallId } = event;
      return {
        type,
        stepKey,
        attemptSeq,
        toolCallId,
        ...(event.type === 'tool_end' ? { outcome: event.outcome } : { toolName: event.toolName }),
      };
    }
  }
}

export type TurnEvent =
  | ReturnType<typeof attemptEvent>
  | Extract<StatelessEvent, { type: 'agent_start' | 'agent_end' | 'action' | 'cue_user' }>
  | { type: 'text'; messageId: string; offset: number; text: string }
  | { type: 'generated'; sessionClosed: boolean; teachingAgentFailedOrEmpty: boolean };

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { AgentEvent, AgentToolResult } from '@earendil-works/pi-agent-core';
import { createLogger } from '@/lib/logger';

const log = createLogger('AgentToolObserver');

export interface AgentStepKey {
  readonly runId: string;
  readonly stepSeq: number;
}

const stepContext = new AsyncLocalStorage<AgentStepKey>();

/** The current agent model step, available in its injected transport and downstream callbacks. */
export function getAgentStepKey(): AgentStepKey | undefined {
  return stepContext.getStore();
}

export type ToolActor =
  | { readonly actor: 'director'; readonly agentId?: never; readonly messageId?: never }
  | { readonly actor: 'child'; readonly agentId: string; readonly messageId: string };

type ToolAttempt = ToolActor & {
  stepKey: AgentStepKey;
  toolCallId: string;
  /** Distinguishes repeated provider IDs within one model step. */
  attemptSeq: number;
  toolName: string;
  args: unknown;
  startedAt: number;
};

export type AgentToolEvent =
  | (ToolAttempt & { type: 'tool_start' })
  | (ToolAttempt & { type: 'tool_blocked'; reason: string; durationMs: number })
  | {
      type: 'tool_end';
      stepKey: AgentStepKey;
      toolCallId: string;
      attemptSeq: number;
      outcome: 'ok' | 'error';
      isError: boolean;
      result: Pick<AgentToolResult<unknown>, 'content' | 'details'>;
      durationMs: number;
    };

/** Observes an attempt before validation and its settlement. An interrupted attempt may have no settlement. */
export type ToolEventObserver = (event: AgentToolEvent) => void | Promise<void>;

export function createToolObserver(actor: ToolActor, onEvent: ToolEventObserver) {
  const runId = randomUUID();
  let stepSeq = 0;
  let attemptSeq = 0;
  let stepKey: AgentStepKey | undefined;
  // buildAgent configures sequential tool execution, including within one model step.
  let pending: (ToolAttempt & { started: number }) | undefined;

  function emit(event: AgentToolEvent) {
    // Inputs and results are also used by the agent. Give the observer its own
    // snapshot, and keep both synchronous and asynchronous failures detached.
    const warn = () => log.warn('Tool execution observer failed');
    try {
      void Promise.resolve(onEvent(structuredClone(event))).catch(warn);
    } catch {
      warn();
    }
  }

  function settleAttempt(toolCallId: string) {
    if (pending?.toolCallId !== toolCallId) return;
    const { started, ...attempt } = pending;
    pending = undefined;
    return { attempt, durationMs: performance.now() - started };
  }

  return {
    nextStep(): AgentStepKey {
      return Object.freeze({ runId, stepSeq: ++stepSeq });
    },
    runStep<T>(key: AgentStepKey, run: () => T): T {
      stepKey = key;
      attemptSeq = 0;
      return stepContext.run(key, run);
    },
    block(toolCallId: string, reason: string) {
      const settled = settleAttempt(toolCallId);
      if (settled) {
        emit({ type: 'tool_blocked', ...settled.attempt, durationMs: settled.durationMs, reason });
      }
    },
    onAgentEvent(event: AgentEvent, signal: AbortSignal) {
      if (event.type === 'tool_execution_start' && stepKey && !signal.aborted) {
        const attempt: ToolAttempt = {
          ...actor,
          stepKey,
          toolCallId: event.toolCallId,
          attemptSeq: ++attemptSeq,
          toolName: event.toolName,
          args: event.args,
          startedAt: Date.now(),
        };
        pending = { ...attempt, started: performance.now() };
        emit({ type: 'tool_start', ...attempt });
      } else if (event.type === 'tool_execution_end') {
        const settled = settleAttempt(event.toolCallId);
        // Pi emits an error result even when execution stopped on cancellation.
        // Keep the start unpaired in that case so a consumer can see interruption.
        if (!settled || (signal.aborted && event.isError)) return;
        const { content, details } = event.result as AgentToolResult<unknown>;
        emit({
          type: 'tool_end',
          stepKey: settled.attempt.stepKey,
          toolCallId: event.toolCallId,
          attemptSeq: settled.attempt.attemptSeq,
          outcome: event.isError ? 'error' : 'ok',
          isError: event.isError,
          result: { content, details },
          durationMs: settled.durationMs,
        });
      } else if (event.type === 'agent_end') {
        pending = undefined;
        stepKey = undefined;
      }
    },
  };
}

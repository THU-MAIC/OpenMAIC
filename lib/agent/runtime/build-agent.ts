/**
 * MAIC Agent — agent runtime construction.
 *
 * Stands up a pi `Agent` with:
 * - injected StreamFn (-> OpenMAIC connector),
 * - request-scoped tools supplied by the route,
 * - a caller-supplied `beforeToolCall` allowlist gate (which also blocks calls
 *   whose arguments were not valid JSON),
 * - a `afterToolCall` quota hook (v0 stub: unlimited).
 */
import {
  Agent,
  type AfterToolCallContext,
  type AfterToolCallResult,
  type AgentMessage,
  type AgentOptions,
  type AgentTool,
  type StreamFn,
} from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import { makeAllowlistGate } from './allowlist';
import { makeQuotaHook } from './quota';
import { hasLengthToolCallProvenance } from './stream-fn';
import { toolArgumentsError } from './tool-call-arguments';
import { withAgentToolTimeout } from './tool-timeout';
import { createToolObserver, type AgentStepKey, type ToolObserverConfig } from './tool-observer';

// pi needs *a* model object on state; the injected StreamFn ignores it and uses
// OpenMAIC's resolved model, so this is a metadata stub (high contextWindow so
// the harness never tries to compact).
const STUB_MODEL = {
  id: 'maic-connector',
  name: 'maic-connector',
  api: 'unknown',
  provider: 'unknown',
  baseUrl: '',
  reasoning: false,
  input: [],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 8192,
} as unknown as Model<Api>;

export interface BuildAgentOptions {
  streamFn: StreamFn;
  systemPrompt: string;
  tools: AgentTool[];
  /**
   * Optional pi model for the agent's initial state. Defaults to the connector
   * metadata stub; the injected StreamFn resolves the real model itself.
   */
  model?: Model<Api>;
  /** Tool names allowed for this agent. Callers must declare their boundary. */
  allowedToolNames: ReadonlySet<string>;
  /** The host may add tools after a step. They still require the caller's allowlist. */
  loadToolsAfterTurn?: (results: readonly AgentMessage[]) => AgentTool[];
  /** Zero disables elapsed-time limits while retaining caller cancellation. */
  toolTimeoutMs?: number;
  /** Prior conversation turns to seed the agent with, so it has multi-turn memory. */
  history?: AgentMessage[];
  /** Optional Pi context transform, used by the Director's native compaction path. */
  transformContext?: (
    messages: AgentMessage[],
    signal?: AbortSignal,
    stepKey?: AgentStepKey,
  ) => Promise<AgentMessage[]>;
  /** Optional observer for run, step and tool events. */
  toolObserver?: ToolObserverConfig;
  /** Optional Pi message conversion, required when a context transform emits custom roles. */
  convertToLlm?: AgentOptions['convertToLlm'];
  /** Request-specific prerequisites run after the shared permission and JSON checks. */
  beforeToolCall?: AgentOptions['beforeToolCall'];
  /** Optional request-scoped hook composed with the shared quota hook. */
  afterToolCall?: (
    context: AfterToolCallContext,
    signal?: AbortSignal,
  ) => Promise<AfterToolCallResult | undefined> | AfterToolCallResult | undefined;
}

export function buildAgent(opts: BuildAgentOptions): Agent {
  const quotaHook = makeQuotaHook({ remaining: () => Number.MAX_SAFE_INTEGER });
  const allowlistGate = makeAllowlistGate(opts.allowedToolNames);
  const observer = opts.toolObserver ? createToolObserver(opts.toolObserver) : undefined;
  const wrapTool = (tool: AgentTool): AgentTool => {
    const bounded = withAgentToolTimeout(tool, opts.toolTimeoutMs);
    if (!observer) return bounded;
    return {
      ...bounded,
      execute: (toolCallId, ...args) =>
        observer.runToolExecution(toolCallId, bounded.name, () =>
          bounded.execute(toolCallId, ...args),
        ),
    };
  };
  let preparedStep: AgentStepKey | undefined;
  const transformContext = opts.transformContext;
  const agent = new Agent({
    streamFn: observer
      ? (...args) => {
          const stepKey = preparedStep ?? observer.nextStep();
          preparedStep = undefined;
          return observer.runStep(stepKey, () => opts.streamFn(...args));
        }
      : opts.streamFn,
    transformContext:
      observer && transformContext
        ? (messages, signal) => {
            preparedStep = observer.nextStep();
            const stepKey = preparedStep;
            return observer.runContext(stepKey, () => transformContext(messages, signal, stepKey));
          }
        : transformContext,
    convertToLlm: opts.convertToLlm,
    toolExecution: 'sequential',
    initialState: {
      systemPrompt: opts.systemPrompt,
      model: opts.model ?? STUB_MODEL,
      tools: opts.tools.map(wrapTool),
      // Seed prior turns so `agent.prompt(newMessage)` runs with the full
      // conversation in context — without this the agent is stateless per turn.
      ...(opts.history && opts.history.length > 0 ? { messages: opts.history } : {}),
    },
    beforeToolCall: async (context, signal) => {
      const blocked = await allowlistGate(context);
      if (signal?.aborted) return blocked;
      if (blocked?.block) {
        observer?.block(context.toolCall.id, blocked.reason ?? 'Tool execution was blocked');
        return blocked;
      }
      // Arguments that were not valid JSON never reach a tool: when schema
      // validation passed anyway (all-optional parameters), fail with the
      // parse diagnosis instead of running with defaults.
      const argumentsError = toolArgumentsError(context.toolCall.arguments);
      if (argumentsError) {
        observer?.block(context.toolCall.id, argumentsError);
        return { block: true, reason: argumentsError };
      }
      const prerequisite = await opts.beforeToolCall?.(context, signal);
      if (prerequisite?.block && !signal?.aborted)
        observer?.block(context.toolCall.id, prerequisite.reason ?? 'Tool execution was blocked');
      return prerequisite;
    },
    afterToolCall: async (context, signal) => {
      const markerIsError =
        typeof context.result === 'object' &&
        context.result !== null &&
        Object.prototype.hasOwnProperty.call(context.result, 'isError') &&
        (context.result as { isError?: unknown }).isError === true;
      const baseIsError = context.isError || markerIsError;
      const normalizedContext = baseIsError ? { ...context, isError: true } : context;
      const quotaResult = await quotaHook(normalizedContext);
      const requestResult = await opts.afterToolCall?.(normalizedContext, signal);
      if (!quotaResult && !requestResult && !baseIsError) return undefined;
      return {
        ...quotaResult,
        ...requestResult,
        isError: baseIsError || quotaResult?.isError === true || requestResult?.isError === true,
        terminate: quotaResult?.terminate === true || requestResult?.terminate === true,
      };
    },
  });

  // Pi snapshots the tools at loop start. Update that snapshot as well as
  // the agent state used by later prompts. A call in the same batch as the
  // prerequisite cannot use a tool which has not been enabled yet.
  const loadTools = opts.loadToolsAfterTurn;
  if (loadTools) {
    agent.prepareNextTurnWithContext = ({ context, toolResults }) => {
      const added = loadTools(toolResults);
      if (!added.length) return;
      const tools = [...agent.state.tools, ...added.map(wrapTool)];
      agent.state.tools = tools;
      return { context: { ...context, tools } };
    };
  }

  let terminalBarrierActive = false;
  agent.subscribe((event, signal) => {
    observer?.onAgentEvent(event, signal);
    if (event.type === 'turn_end' || event.type === 'agent_end') preparedStep = undefined;
    if (
      event.type === 'turn_end' &&
      event.message.role === 'assistant' &&
      event.message.stopReason === 'length' &&
      hasLengthToolCallProvenance(event.message)
    ) {
      terminalBarrierActive = true;
      agent.clearAllQueues();
    } else if (event.type === 'agent_end') {
      terminalBarrierActive = false;
    }
  });

  const steer = agent.steer.bind(agent);
  agent.steer = (message) => {
    if (!terminalBarrierActive) steer(message);
  };
  const followUp = agent.followUp.bind(agent);
  agent.followUp = (message) => {
    if (!terminalBarrierActive) followUp(message);
  };

  return agent;
}

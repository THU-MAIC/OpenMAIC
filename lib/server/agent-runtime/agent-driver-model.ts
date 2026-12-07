import type { Api, Model } from '@earendil-works/pi-ai';
import { UNKNOWN_MODEL_RESERVED_OUTPUT_TOKENS } from '@/lib/ai/model-fallbacks';
import { getModelInfo } from '@/lib/ai/providers';
import type { ProviderId } from '@/lib/types/provider';

import { serverLanguageModelAdapter } from '@/lib/server/model-config/server-adapters';
import { slotLanguageModel } from '@/lib/server/model-config/llm';
import {
  lookupSlot,
  SlotDisabledError,
  SlotUnassignedError,
} from '@/lib/server/model-config/runtime';
import type { ResolvedModel } from '@/lib/server/resolve-model';
import { ContextBudgetError } from '@/lib/agent/runtime/context-budget-error';

export const AGENT_DRIVER_STAGE = 'maic-agent-driver' as const;
// Shared with the fallback budget (`lib/ai/model-fallbacks.ts`); re-exported
// so existing import sites keep working.
export { UNKNOWN_MODEL_RESERVED_OUTPUT_TOKENS };
// The agent slot owns the model choice. This adapter only enforces its transport
// contract: no thinking effort of its own and an OpenAI-compatible pi api/dialect. The actual HTTP transport is selected by
// lib/ai/providers.ts.
const OPENAI_PI_APIS = new Set<Api>(['openai-completions', 'openai-responses']);
const DEFAULT_DRIVER_API: Api = 'openai-completions';

export function buildPiDriverModel(
  connection: ResolvedModel,
  configuredApi?: string,
  routeContextWindow?: number,
): Model<Api> {
  if (!configuredApi || !OPENAI_PI_APIS.has(configuredApi)) {
    throw new Error(
      `The agent slot has unsupported pi api/dialect ` +
        `${JSON.stringify(configuredApi)} for model id ${connection.modelId}.`,
    );
  }
  return {
    id: connection.modelId,
    name: connection.modelId,
    api: configuredApi,
    provider: connection.providerId,
    baseUrl: connection.baseUrl ?? '',
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Context-window value chain: route operator pin > catalog model window >
    // conservative 128k fallback. The fallback is only an internal estimate
    // used to decide when to compact; it is not sent to the model API. It must
    // stay below the gateway's real request limit so compaction remains
    // reachable before the gateway rejects an oversized prompt.
    contextWindow: routeContextWindow ?? connection.modelInfo?.contextWindow ?? 128_000,
    // Pi requires Model.maxTokens. For known models this is the real catalog
    // output window. For unknown models 8192 is only a deterministic internal
    // compaction reservation; resolveAgentDriverModel deliberately exposes an
    // independent undefined wireMaxOutputTokens when output capacity is unknown.
    // Teaching reserves this space when preparing input too, but sends an
    // output allowance only when the connector declares a real output window.
    maxTokens: connection.modelInfo?.outputWindow ?? UNKNOWN_MODEL_RESERVED_OUTPUT_TOKENS,
  } as Model<Api>;
}

/**
 * Resolve the driver through the `agent` slot for `workspaceId` (where an
 * older deployment's translated defaults leave the agent off). The slot requires tool calling; a model the catalogue says lacks it is
 * refused. The transport dialect defaults to openai-completions.
 */
export async function resolveAgentDriverModel(workspaceId: string | null = null): Promise<{
  connection: ResolvedModel;
  piModel: Model<Api>;
  /** Catalog limit clamped to the context window; undefined omits max_tokens on the wire. */
  wireMaxOutputTokens?: number;
  /** Internal compaction output-space estimate; never used as a conversation API limit. */
  reservedOutputTokens: number;
  /** Teaching prepares one request that either configured slot target can serve. */
  teaching: { piModel: Model<Api>; wireMaxOutputTokens?: number };
}> {
  const resolution = await lookupSlot('agent', workspaceId);
  if (resolution.status === 'disabled') throw new SlotDisabledError('agent');
  if (resolution.status === 'unassigned') throw new SlotUnassignedError('agent');
  if (resolution.requirements.some((check) => check.status === 'unmet')) {
    throw new Error(
      `The agent model ${resolution.modelId} does not support tool calling; choose another model for the agent.`,
    );
  }
  // An effort inherited from an ancestor was already dropped by the
  // resolution, and saving refuses one on the slot itself; this backstop only
  // catches a configuration stored before that check existed.
  if (resolution.thinking?.effort !== undefined) {
    throw new Error(
      `The agent slot must not set thinking.effort because ${resolution.modelId} ` +
        `cannot combine reasoning_effort with function tools on this transport. ` +
        `Remove the thinking effort from the agent slot.`,
    );
  }
  const connection = await slotLanguageModel(resolution);
  const piModel = buildPiDriverModel(
    connection,
    resolution.api ?? DEFAULT_DRIVER_API,
    resolution.contextWindow,
  );
  // Reconcile the output reservation with the effective context window so the
  // conversation, its compaction summary and the context budget check agree.
  // Only a reservation that consumes the entire window is repaired (to half
  // the window, sent on the wire too); every other cap is kept as configured.
  const outputCeiling = Math.floor(piModel.contextWindow / 2);
  const requestedOutput =
    connection.modelInfo?.outputWindow ?? UNKNOWN_MODEL_RESERVED_OUTPUT_TOKENS;
  if (
    !Number.isFinite(outputCeiling) ||
    outputCeiling < 1 ||
    !Number.isFinite(requestedOutput) ||
    requestedOutput < 1
  ) {
    throw new ContextBudgetError('invalid_output_budget');
  }
  const needsOutputFallback = requestedOutput >= piModel.contextWindow;
  const reservedOutputTokens = needsOutputFallback ? outputCeiling : requestedOutput;
  const wireMaxOutputTokens =
    connection.modelInfo?.outputWindow !== undefined || needsOutputFallback
      ? reservedOutputTokens
      : undefined;
  piModel.maxTokens = reservedOutputTokens;
  const capacity = (value: number | undefined) =>
    value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined;
  const fallback =
    serverLanguageModelAdapter(resolution.registryId) ||
    resolution.fallbackRequirements?.some((check) => check.status === 'unmet')
      ? undefined
      : resolution.fallback;
  const fallbackInfo =
    fallback?.catalogue !== false && fallback?.modelId
      ? getModelInfo(fallback.registryId as ProviderId, fallback.modelId)
      : undefined;
  // A context window declared for the fallback covers one the catalogue does
  // not describe. A fallback on an endpoint that distrusts the catalogue is
  // never looked up there, so its declaration also wins a name collision.
  const fallbackContextWindow = fallbackInfo?.contextWindow ?? fallback?.declaredContextWindow;
  const primaryOutput = capacity(wireMaxOutputTokens);
  const fallbackOutput = capacity(fallbackInfo?.outputWindow);
  // Do not copy a primary-only allowance/window to a smaller fallback. Unknown
  // metadata keeps max_tokens omitted, just as for an unknown primary. The
  // existing 128K/8192 estimates remain input-planning estimates only.
  const teaching = {
    piModel: fallback
      ? {
          ...piModel,
          contextWindow: Math.min(
            capacity(piModel.contextWindow) ?? 128_000,
            capacity(fallbackContextWindow) ?? 128_000,
          ),
          maxTokens: Math.min(
            primaryOutput ?? UNKNOWN_MODEL_RESERVED_OUTPUT_TOKENS,
            fallbackOutput ?? UNKNOWN_MODEL_RESERVED_OUTPUT_TOKENS,
          ),
        }
      : piModel,
    wireMaxOutputTokens: fallback
      ? primaryOutput && fallbackOutput
        ? Math.min(primaryOutput, fallbackOutput)
        : undefined
      : primaryOutput,
  };
  return {
    connection,
    piModel,
    wireMaxOutputTokens,
    reservedOutputTokens,
    teaching,
  };
}


import type { NextRequest } from 'next/server';
import type { ModelWithInfo } from '@/lib/ai/providers';
import type { ThinkingConfig } from '@/lib/types/provider';
import type { LlmStage } from '@/lib/server/model-routes';
import type { SlotResolvedModel } from '@/lib/server/model-config/llm';

export interface ResolvedModel extends ModelWithInfo {
  /** Original model string (e.g. "openai/gpt-4o-mini") */
  modelString: string;
  /** Resolved provider ID (e.g. "openai", "ollama") */
  providerId: string;
  /** Resolved model ID (e.g. "gpt-4o-mini") */
  modelId: string;
  /** Effective API key after server-side fallback resolution */
  apiKey: string;
  /** Effective base URL after server/client resolution */
  baseUrl?: string;
  /** Thinking configuration from the assigned slot. */
  thinkingConfig?: ThinkingConfig;
  /**
   * Whether the primary comes from deployment configuration and may arm an operator fallback.
   * Callers pass this through to callLLM's `fallbackOptions.serverManaged`.
   */
  serverManaged: boolean;
}

export interface ModelRequest {
  stage: LlmStage;
  requireToolCalling?: boolean;
  workspaceId?: string | null;
}

export async function resolveModel(params: ModelRequest): Promise<SlotResolvedModel> {
  const { resolveStageModel } = await import('@/lib/server/model-config/llm');
  return resolveStageModel({
    stage: params.stage,
    workspaceId: params.workspaceId ?? null,
    requireToolCalling: params.requireToolCalling,
  });
}

export async function resolveModelFromRequest(
  req: NextRequest,
  stage: LlmStage,
): Promise<SlotResolvedModel> {
  const { requestWorkspaceId } = await import('@/lib/server/model-config/runtime');
  return resolveModel({ stage, workspaceId: await requestWorkspaceId(req) });
}

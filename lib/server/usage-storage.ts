import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { usageExecution, usageOwner } from './usage-context';
import type { UsageFilter } from '@/lib/persistence/usage-records';
import { createLogger } from '@/lib/logger';
import { hasBillableTokens, type NormalizedUsage } from '@/lib/usage/normalize';

const log = createLogger('UsageStorage');

/** What kind of generation produced this usage. */
export type UsageKind = 'llm' | 'image' | 'video' | 'tts' | 'asr';
/** Unit of the non-token quantity. */
export type UsageUnit = 'token' | 'image' | 'second' | 'character';

/** Input to record one generation's usage. */
export interface UsageRecordInput {
  /** Server-resolved owner; never accept this from client input. */
  ownerId?: string;
  runId?: string;
  materialId?: string;
  /** Modality. Defaults to 'llm'. */
  kind?: UsageKind;
  source: string;
  providerId: string;
  modelId: string;
  modelString: string;
  /** Token usage (LLM only). */
  usage?: NormalizedUsage;
  /** Non-token quantity: images count / seconds / characters. */
  quantity?: number;
  /** Unit for `quantity`. */
  unit?: UsageUnit;
}

/** A persisted usage row — pure usage, no cost. */
export interface UsageRecord {
  id: string;
  /** Missing on historical/unattributed records. */
  ownerId?: string;
  runId?: string;
  materialId?: string;
  nodeId?: string;
  createdAt: number;
  kind: UsageKind;
  source: string;
  providerId: string;
  modelId: string;
  modelString: string;
  // LLM token counts (0 for non-LLM rows).
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  // Non-token usage (e.g. image count, video seconds, TTS characters).
  quantity?: number;
  unit?: UsageUnit;
}

const ZERO_USAGE: NormalizedUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  reasoningTokens: 0,
};

/**
 * Records one generation's usage in PostgreSQL. Fire-and-forget: never throws —
 * a logging failure must not break generation.
 *
 * - LLM rows: require billable tokens (skips empty usage, e.g. a streamed
 *   OpenAI-compatible response that omitted usage).
 * - Non-LLM rows (image/video/tts/asr): require quantity > 0.
 */
export async function recordUsage(input: UsageRecordInput): Promise<void> {
  // Unmocked model tests must not write into a deployment database.
  if (process.env.VITEST || process.env.NODE_ENV === 'test') return;

  try {
    const kind: UsageKind = input.kind ?? 'llm';
    const usage = input.usage ?? ZERO_USAGE;

    if (kind === 'llm') {
      if (!hasBillableTokens(usage)) return;
    } else if (!input.quantity || input.quantity <= 0) {
      if (kind === 'video') {
        log.warn(`Skipped usage for ${input.modelString} because the video duration is unknown`);
      }
      return;
    }

    const now = new Date();
    const execution = usageExecution();
    const runId =
      input.runId ?? (execution?.kind === 'generation-run' ? execution.runId : undefined);
    const materialId =
      input.materialId ??
      (execution?.kind === 'material-extraction' ? execution.materialId : undefined);
    const record: UsageRecord = {
      id: randomUUID(),
      nodeId: process.env.OPENMAIC_NODE_ID?.trim() || hostname(),
      ownerId: input.ownerId ?? (await usageOwner()),
      ...(runId ? { runId } : {}),
      ...(materialId ? { materialId } : {}),
      createdAt: now.getTime(),
      kind,
      source: input.source,
      providerId: input.providerId,
      modelId: input.modelId,
      modelString: input.modelString,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      reasoningTokens: usage.reasoningTokens,
      ...(input.quantity != null ? { quantity: input.quantity } : {}),
      ...(input.unit ? { unit: input.unit } : {}),
    };

    if (execution) {
      // Before the write, so a host still sees usage the database refused.
      const { reportGenerationUsage } = await import('@/lib/server/generation-run-hooks/runtime');
      reportGenerationUsage(record, execution);
    }
    const { pool } = await usagePersistence();
    const { insertUsageRecord } = await import('@/lib/persistence/usage-records');
    await insertUsageRecord(pool, record);
  } catch (err) {
    log.warn('Failed to record usage (ignored):', err);
  }
}

/** A non-LLM modality usage event (image / video / tts / asr). */
export interface GenerationUsageInput {
  ownerId?: string;
  runId?: string;
  materialId?: string;
  kind: Exclude<UsageKind, 'llm'>;
  unit: UsageUnit;
  providerId: string;
  /** The client-requested model id; falls back to providerId when absent. */
  modelId?: string;
  quantity: number;
}

/**
 * Records a non-LLM generation's usage. Thin wrapper over {@link recordUsage}
 * that derives `source` (= kind) and `modelString` (`provider:model`) from the
 * modality, so the generate routes don't each repeat that construction.
 * Fire-and-forget like `recordUsage`.
 */
export function recordGenerationUsage(input: GenerationUsageInput): Promise<void> {
  const modelId = input.modelId || input.providerId;
  return recordUsage({
    kind: input.kind,
    ownerId: input.ownerId,
    runId: input.runId,
    materialId: input.materialId,
    unit: input.unit,
    source: input.kind,
    providerId: input.providerId,
    modelId,
    modelString: `${input.providerId}:${modelId}`,
    quantity: input.quantity,
  });
}

/** Use the same shared reporting source on every replica; never fall back to local files. */
export async function readUsageRecords(opts: UsageFilter = {}): Promise<UsageRecord[]> {
  const { pool } = await usagePersistence();
  const { queryUsageRecords } = await import('@/lib/persistence/usage-records');
  return queryUsageRecords(pool, opts);
}

async function usagePersistence() {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error('DATABASE_URL is required for usage storage');
  const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
  return getServerPersistenceProvider(connectionString);
}

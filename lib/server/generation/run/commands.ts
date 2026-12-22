/**
 * The commands that put a run back in progress, shared by the web routes and
 * the Runtime kernel: the owner's models must be authorized, the owner's
 * limit applies, and the runner is woken for the run.
 */
import { wakeOwnerMaterialExtractor } from '@/lib/server/materials/extractor-wake';
import { assertWorkspaceModelsAuthorized } from '@/lib/server/model-config/runtime';

import { generationRunConfig } from './config';
import type { ConfirmOutlineCommand, RetryCommand } from './input';
import { wakeGenerationRunner } from './runner';
import { GENERATION_MODEL_SLOTS } from './start';
import {
  confirmGenerationRunOutline,
  retryGenerationRun,
  type CommandKey,
  type CommandResult,
} from './store';

/**
 * What {@link confirmGenerationRunOutline} and {@link retryGenerationRun} are
 * limited by. Models that are not authorized refuse the command, but not the
 * repeat of one accepted under an owner-wide key, which is known only later.
 */
async function commandLimits(ownerId: string, command: CommandKey) {
  let refusal: unknown;
  try {
    await assertWorkspaceModelsAuthorized(ownerId, GENERATION_MODEL_SLOTS);
  } catch (error) {
    if (!command.ownerWide) throw error;
    refusal = error;
  }
  return { maxActiveRunsPerOwner: generationRunConfig().maxActiveRunsPerOwner, refusal };
}

/** Null for a run the owner cannot see; throws what the store and `startRefusal` name. */
export async function confirmRunOutline(
  runId: string,
  ownerId: string,
  command: ConfirmOutlineCommand & CommandKey,
): Promise<CommandResult | null> {
  const limits = await commandLimits(ownerId, command);
  const result = await confirmGenerationRunOutline(runId, ownerId, command, limits);
  if (result) wakeGenerationRunner();
  return result;
}

/** Null for a run the owner cannot see; throws what the store and `startRefusal` name. */
export async function retryRun(
  runId: string,
  ownerId: string,
  command: RetryCommand & CommandKey,
): Promise<CommandResult | null> {
  const limits = await commandLimits(ownerId, command);
  const result = await retryGenerationRun(runId, ownerId, command, limits);
  if (result) {
    wakeGenerationRunner();
    // A Retry at the materials restarts their failed extractions.
    wakeOwnerMaterialExtractor();
  }
  return result;
}

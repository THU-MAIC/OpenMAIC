/**
 * The commands that put a run back in progress, shared by the web routes and
 * the Runtime kernel: the owner's models must be authorized, the owner's
 * limit applies, and the runner is woken for the run.
 */
import { wakeOwnerMaterialExtractor } from '@/lib/server/materials/extractor-wake';
import { getGenerationRunHooks } from '@/lib/server/generation-run-hooks/registry';
import {
  authorizeGenerationStart,
  GenerationStartRefusedError,
} from '@/lib/server/generation-run-hooks/runtime';
import { assertWorkspaceModelsAuthorized } from '@/lib/server/model-config/runtime';

import type { ConfirmOutlineCommand, RetryCommand } from './input';
import { wakeGenerationRunner } from './runner';
import { GENERATION_MODEL_SLOTS, ownerRunLimits, type StartRequest } from './start';
import {
  CommandWouldApply,
  confirmGenerationRunOutline,
  retryGenerationRun,
  type AdmittedCommandOptions,
  type CommandKey,
  type CommandResult,
  type StoredRun,
} from './store';

/**
 * Carry out a command that puts a run back to work, once the host's
 * `authorizeStart` let it through. The host is asked outside of a transaction
 * and only about a command that would be carried out: a repeat, a run the owner
 * cannot see and a state that does not allow the command are answered without
 * it. A refusal changes nothing, and its key can be used again.
 *
 * Models that are not authorized refuse the command, but not the repeat of one
 * accepted under an owner-wide key, which is known only later.
 */
async function admitted(
  command: CommandKey & RetryCommand,
  action: 'confirm-outline' | 'retry',
  { principal, request, origin }: StartRequest,
  apply: (options: AdmittedCommandOptions) => Promise<CommandResult | null>,
): Promise<CommandResult | null> {
  const { ownerId } = principal;
  let refusal: unknown;
  try {
    await assertWorkspaceModelsAuthorized(ownerId, GENERATION_MODEL_SLOTS);
  } catch (error) {
    if (!command.ownerWide) throw error;
    refusal = error;
  }
  const { maxActiveRunsPerOwner } = ownerRunLimits();
  if (!getGenerationRunHooks().authorizeStart) return apply({ maxActiveRunsPerOwner, refusal });
  let run: StoredRun;
  try {
    // Without the limit, which the host may set for this owner.
    return await apply({ maxActiveRunsPerOwner: Infinity, refusal, dryRun: true });
  } catch (error) {
    if (!(error instanceof CommandWouldApply)) throw error;
    run = error.run;
  }
  try {
    const admission = await authorizeGenerationStart({
      action,
      runId: run.id,
      ...(command.media && { media: command.media }),
      attributes: run.hostAttributes ?? {},
      principal,
      ownerId,
      input: run.input,
      request,
      origin,
    });
    const { attributes, limits } = admission!;
    return await apply({ ...ownerRunLimits(limits), attributes });
  } catch (error) {
    if (!(error instanceof GenerationStartRefusedError)) throw error;
    // The host does not refuse the repeat of a command accepted meanwhile.
    return apply({ maxActiveRunsPerOwner, refusal: error });
  }
}

/** Null for a run the owner cannot see; throws what the store and `startRefusal` name. */
export async function confirmRunOutline(
  runId: string,
  command: ConfirmOutlineCommand & CommandKey,
  request: StartRequest,
): Promise<CommandResult | null> {
  const result = await admitted(command, 'confirm-outline', request, (options) =>
    confirmGenerationRunOutline(runId, request.principal.ownerId, command, options),
  );
  if (result) wakeGenerationRunner();
  return result;
}

/** Null for a run the owner cannot see; throws what the store and `startRefusal` name. */
export async function retryRun(
  runId: string,
  command: RetryCommand & CommandKey,
  request: StartRequest,
): Promise<CommandResult | null> {
  const result = await admitted(command, 'retry', request, (options) =>
    retryGenerationRun(runId, request.principal.ownerId, command, options),
  );
  if (result) {
    wakeGenerationRunner();
    // A Retry at the materials restarts their failed extractions.
    wakeOwnerMaterialExtractor();
  }
  return result;
}

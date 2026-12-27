/** A run as an accepted start leaves it, without the checks of a start. */
import {
  createGenerationRunOnce,
  generateRunId,
  readGenerationRun,
  type RunLimits,
  type StoredRun,
} from '@/lib/server/generation/run/store';
import type { GenerationRunInput } from '@/lib/server/generation/run/types';

export async function createGenerationRun(
  ownerId: string,
  input: GenerationRunInput,
  limits: RunLimits = { maxActiveRunsPerOwner: 50, maxWaitingRunsPerOwner: 50 },
): Promise<StoredRun> {
  const id = generateRunId();
  await createGenerationRunOnce(ownerId, input, crypto.randomUUID(), { id, ...limits });
  return (await readGenerationRun(id, ownerId))!;
}

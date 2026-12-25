/** How a course run waits for the extraction of its materials. */
import {
  extractionFinished,
  publicExtractionFailure,
} from '@/lib/persistence/material-extraction-format';
import {
  getReadyOwnerMaterials,
  startOwnerMaterialExtractions,
  type OwnerMaterialExtraction,
  type OwnerMaterialRecord,
} from '@/lib/persistence/owner-materials';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { ClassroomMaterialsUnavailableError } from '@/lib/server/classroom-materials';
import { StepRefusal } from '@/lib/server/generation/steps/context';

import { wakeOwnerMaterialExtractor } from './extractor-wake';

/** A material's extraction failed: the run's material step fails with its error. */
export class MaterialExtractionFailedError extends StepRefusal<string> {
  constructor(
    readonly materialId: string,
    extraction: OwnerMaterialExtraction,
  ) {
    const failure = publicExtractionFailure(extraction);
    super(failure.errorCode, failure.error);
    this.name = 'MaterialExtractionFailedError';
  }
}

/**
 * Wait until every one of `records` (ready uploads of the run's owner) has a
 * finished extraction, and answer them as they are then. Materials never
 * extracted (`idle`) are started first; one that failed fails the wait with
 * its reason. Polls the rows (`pollMs`) and honours `signal` (the run's lease
 * and shutdown). There is no deadline: a material may wait in the queue, and
 * its worker limits how long each extractor may take.
 */
export async function awaitOwnerMaterialExtractions(
  records: readonly OwnerMaterialRecord[],
  signal: AbortSignal | undefined,
  { pollMs = 500 }: { pollMs?: number } = {},
): Promise<OwnerMaterialRecord[]> {
  if (records.length === 0) return [];
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  const owner = records[0]!.ownerId;
  const ids = records.map((record) => record.id);
  const idle = records.filter((record) => (record.extraction?.status ?? 'idle') === 'idle');
  if (idle.length > 0) {
    await startOwnerMaterialExtractions(
      pool,
      owner,
      idle.map((record) => record.id),
      ['idle'],
    );
    wakeOwnerMaterialExtractor();
  }
  let current = records;
  for (;;) {
    const failed = current.find((record) => record.extraction?.status === 'failed');
    if (failed) throw new MaterialExtractionFailedError(failed.id, failed.extraction!);
    if (current.every(extractionFinished)) return [...current];
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, pollMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    const found = await getReadyOwnerMaterials(pool, owner, ids);
    const byId = new Map(found.map((record) => [record.id, record]));
    current = ids.map((id) => {
      const record = byId.get(id);
      // Deleted while the run waited on it.
      if (!record) throw new ClassroomMaterialsUnavailableError();
      // Its owner stopped it: nothing will finish it, so the wait ends too.
      if (record.extraction?.status === 'idle') {
        throw new MaterialExtractionFailedError(record.id, record.extraction);
      }
      return record;
    });
  }
}

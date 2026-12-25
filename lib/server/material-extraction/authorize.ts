/**
 * How a host is asked about an uploaded file (`authorizeMaterial`,
 * `lib/server/generation-run-hooks/types.ts`), and what the agent may have of
 * a file that was not allowed, or not yet.
 *
 * There is no state of its own for it: a material whose processing is `done`
 * was allowed, one that was refused has failed with the reason `refused`.
 */
import {
  extractionFinished,
  extractionRefused,
} from '@/lib/persistence/material-extraction-format';
import type { OwnerExtractionClaim } from '@/lib/persistence/owner-material-extraction';
import type { OwnerMaterialRecord } from '@/lib/persistence/owner-materials';
import { shown } from '@/lib/server/generation-run-hooks/admission';
import { getGenerationRunHooks } from '@/lib/server/generation-run-hooks/registry';
import { decisionOf, reasonOf } from '@/lib/server/generation-run-hooks/runtime';

import { MaterialExtractionError, MaterialRefusedError } from './errors';

/** How long a host may take for one answer. A run that waits holds a slot of the extractor. */
export const MATERIAL_ANSWER_TIMEOUT_MS = 30 * 60_000;

export const asksAboutMaterials = (): boolean =>
  getGenerationRunHooks().authorizeMaterial !== undefined;

type Asked =
  | { stage: 'original'; read: () => Promise<Uint8Array> }
  | { stage: 'text'; text: string };

/**
 * Ask the host about a claimed file or its text. Returns when it is allowed;
 * throws a {@link MaterialRefusedError} when it is refused, and a passing
 * failure when the host did not answer.
 */
export async function admitMaterial(
  claim: OwnerExtractionClaim,
  asked: Asked,
  signal?: AbortSignal,
): Promise<void> {
  const { authorizeMaterial, name } = getGenerationRunHooks();
  // A picture without text has nothing more to decide about than the file.
  if (!authorizeMaterial || (asked.stage === 'text' && !asked.text)) return;
  const hook = `authorizeMaterial (${name})`;
  const { materialId, ownerId, attributes, bytes } = claim;
  let refusal: { code: string; message: string } | undefined;
  try {
    const answer = await answered(
      async () =>
        authorizeMaterial({
          materialId,
          ownerId,
          currentOwnerId: ownerId,
          attributes,
          mimeType: claim.mime ?? 'application/octet-stream',
          bytes,
          ...asked,
        }),
      signal,
    );
    const decision = decisionOf(answer, hook);
    if (!decision.allow) refusal = reasonOf(decision, hook);
  } catch (error) {
    signal?.throwIfAborted();
    throw new MaterialExtractionError(`${hook} failed`, true, { cause: error });
  }
  if (refusal) throw new MaterialRefusedError(refusal.code, shown(refusal.message));
}

/** The answer, or a rejection once the run is cancelled or the time is up. */
async function answered<T>(ask: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  const timeout = AbortSignal.timeout(MATERIAL_ANSWER_TIMEOUT_MS);
  const ended = signal ? AbortSignal.any([signal, timeout]) : timeout;
  ended.throwIfAborted();
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(ended.reason);
    ended.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([ask(), stopped]);
  } finally {
    ended.removeEventListener('abort', stop);
  }
}

/** The agent asked for a file it may not have. The message is for the agent. */
export class MaterialWithheldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MaterialWithheldError';
  }
}

/**
 * Refuse the agent the original of a library file the host did not allow. A
 * file that was allowed and then could not be extracted stays usable: a picture
 * is looked at, and a recording played, without any text.
 */
export function assertOriginalAllowed({
  kind,
  extraction,
}: Pick<OwnerMaterialRecord, 'kind' | 'extraction'>): void {
  // An image found in a file exists only once the file was allowed.
  if (kind !== 'source') return;
  if (extractionRefused({ extraction })) {
    throw new MaterialWithheldError(
      'This file was refused and cannot be used. Do not try it again.',
    );
  }
  if (!asksAboutMaterials() || extractionFinished({ extraction }) || extraction?.originalAllowed) {
    return;
  }
  throw new MaterialWithheldError(
    'This material cannot be used until it was processed: call extract_material, then ' +
      'wait_for_materials, then try again.',
  );
}

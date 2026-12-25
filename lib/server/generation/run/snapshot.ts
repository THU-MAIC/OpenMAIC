/**
 * A run's full snapshot, as its owner reads it at the Runtime
 * (`GET /v1/generations/{id}/snapshot`).
 */
import { runMediaStates } from './media';
import { readGenerationRunWithMedia, runSnapshot } from './store';
import type { GenerationRunMediaState, GenerationRunSnapshot } from './types';

export interface GenerationRunDetails extends GenerationRunSnapshot {
  /** The state of every image and video the run has reached, by element id. */
  media: Record<string, GenerationRunMediaState>;
  /** What `media` counted, once the run is compacted and `media` is empty. */
  mediaSummary?: { total: number; failed: number };
  /** Speech clips the narration left silent. */
  narrationUnvoiced?: number;
  materialKinds?: Array<'document' | 'media'>;
  materialTruncated?: Record<string, unknown>;
}

/** Null for an unknown run and for another owner's alike. */
export async function readGenerationRunDetails(
  runId: string,
  ownerId: string,
): Promise<GenerationRunDetails | null> {
  // The run and its media in one read, so the two agree.
  const read = await readGenerationRunWithMedia(runId, ownerId);
  if (!read) return null;
  const { run, details } = read;
  const snapshot = runSnapshot(run);
  const media = Object.fromEntries(
    Object.entries(runMediaStates(read.media)).map(([elementId, state]) => {
      const failureSeq = details.mediaFailureSeqs[elementId];
      return [
        elementId,
        (state.status === 'failed' || state.status === 'disabled') && failureSeq !== undefined
          ? { ...state, failureSeq }
          : state,
      ];
    }),
  );
  return {
    ...snapshot,
    ...(snapshot.error && details.failureSeq !== null
      ? { error: { ...snapshot.error, failureSeq: details.failureSeq } }
      : {}),
    media,
    ...(run.mediaSummary ? { mediaSummary: run.mediaSummary } : {}),
    ...(run.narrationUnvoiced > 0 ? { narrationUnvoiced: run.narrationUnvoiced } : {}),
    ...(details.materialKinds ? { materialKinds: details.materialKinds } : {}),
    ...(details.materialTruncated ? { materialTruncated: details.materialTruncated } : {}),
  };
}

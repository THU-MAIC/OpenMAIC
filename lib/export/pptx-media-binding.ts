import type { AssetUrlLeaseState } from '@/lib/media/use-asset-url';
import {
  MISSING_ASSET_LEASE,
  renderableMediaUrl,
  resolveMediaRef,
  type MediaTaskState,
} from '@/lib/media/resolve-media-ref';

/**
 * The manifest-guard predicate: is this ref foreign to the PPTX document's
 * asset manifest, with no task ownership that would legitimate it? A generated
 * task may supply concrete runtime URLs (its objectUrl, or the poster of an
 * element without one) that are runtime metadata rather than document refs;
 * every other ref the layout resolves must come from the manifest. Exported so
 * the guard's foreign-ref rejection stays directly testable.
 */
export function isPptxManifestForeignRef(
  ref: string | undefined,
  manifestRefs: ReadonlySet<string>,
  task: MediaTaskState | undefined,
): boolean {
  return !!ref && !manifestRefs.has(ref) && task?.objectUrl !== ref;
}

export function resolvePptxMediaBinding(
  ref: string | undefined,
  task: MediaTaskState | undefined,
  lease: AssetUrlLeaseState = MISSING_ASSET_LEASE,
  mediaGenerationDisabled = false,
) {
  const resolution = resolveMediaRef(ref, task, lease, mediaGenerationDisabled);
  return { resolution, src: renderableMediaUrl(resolution) ?? '' };
}

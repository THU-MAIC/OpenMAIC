/**
 * This process's material extractor, as the code that starts an extraction
 * reaches it (an upload, a Retry): a wake makes it scan now instead of at its
 * next interval. Kept apart from the extractor so a request does not load the
 * extraction stack to wake it.
 */
const WAKES_KEY = Symbol.for('openmaic.owner-materials.extractor-wakes');
const wakes = ((globalThis as { [WAKES_KEY]?: Set<() => void> })[WAKES_KEY] ??= new Set());

/** Ask this process's extractor to scan now (a no-op where none runs). */
export function wakeOwnerMaterialExtractor(): void {
  for (const wake of wakes) wake();
}

export function registerMaterialExtractorWake(wake: () => void): void {
  wakes.add(wake);
}

export function unregisterMaterialExtractorWake(wake: () => void): void {
  wakes.delete(wake);
}

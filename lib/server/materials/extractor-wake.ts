/**
 * This process's background material extractors, as the routes that start an
 * extraction reach them (an upload, a Retry): a wake makes them scan now
 * instead of at their next interval. Kept apart from the extractors so a route
 * does not load the extraction stack to wake them.
 */
export interface OwnerMaterialExtractorHandle {
  workerId: string;
  /** Scan now (an upload or a Retry started an extraction). */
  wake(): void;
  stop(options?: { timeoutMs?: number }): Promise<void>;
}

const WAKES_KEY = Symbol.for('openmaic.owner-materials.extractor-wakes');
const wakes = ((globalThis as { [WAKES_KEY]?: Set<() => void> })[WAKES_KEY] ??= new Set());

/** Ask this process's extractors to scan now (a no-op where none runs). */
export function wakeOwnerMaterialExtractor(): void {
  for (const wake of wakes) wake();
}

export function registerMaterialExtractorWake(wake: () => void): void {
  wakes.add(wake);
}

export function unregisterMaterialExtractorWake(wake: () => void): void {
  wakes.delete(wake);
}

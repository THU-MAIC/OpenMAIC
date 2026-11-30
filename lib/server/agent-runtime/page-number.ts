import type { Scene } from '@/lib/types/stage';

/**
 * Scenes in page order. A page number is a position in this list, not the
 * stored `order`: an imported course numbers its scenes from 0, so the stored
 * value would be off by one. Every agent tool that takes a page number to pick
 * an existing page, or reports one, counts this way.
 */
export function scenesInPageOrder(scenes: readonly Scene[]): Scene[] {
  return [...scenes].sort((a, b) => a.order - b.order);
}

/** The scene at a 1-based page number, or undefined when there is none. */
export function sceneAtPage(scenes: readonly Scene[], page: number): Scene | undefined {
  return Number.isInteger(page) && page >= 1 ? scenesInPageOrder(scenes)[page - 1] : undefined;
}

/** The 1-based page number of a scene in `scenes`. */
export function pageNumberOf(scenes: readonly Scene[], scene: Scene): number {
  return scenesInPageOrder(scenes).indexOf(scene) + 1;
}

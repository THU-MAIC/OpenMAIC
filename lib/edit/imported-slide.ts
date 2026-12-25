import { stripImportedSizing } from '@openmaic/dsl';
import type { Scene } from '@/lib/types/stage';

/** Only for foreign / pre-contract snapshots. Leave malformed input for the validator. */
export function withoutImportedSizing<T extends Scene>(scene: T): T {
  const content = scene?.content;
  if (content?.type !== 'slide' || !Array.isArray(content.canvas?.elements)) return scene;
  const elements = content.canvas.elements.map((element) =>
    element && typeof element === 'object' ? stripImportedSizing(element) : element,
  );
  return { ...scene, content: { ...content, canvas: { ...content.canvas, elements } } };
}

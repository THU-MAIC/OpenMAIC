import type { PPTElement } from '@openmaic/dsl';
import type { getElementRange } from '@openmaic/geometry';

export const TEXT_BOUNDS_HEADER = 'x-openmaic-text-bounds';
// Only trust the renderer whose text DOM and coordinate system were verified.
export const TEXT_RENDERER = '0.1.14';
type Range = ReturnType<typeof getElementRange>;
export type TextMeasurements = ReadonlyMap<string, Range>;

/** Match indices against the canvas sent for this PNG. Sibling tools can shift
 * indices by deleting elements, so keep only the corresponding stable text IDs. */
export function readTextMeasurements(
  raw: string | null,
  elements: PPTElement[],
): TextMeasurements | undefined {
  if (!raw || raw.length > 2048) return;
  try {
    const data = JSON.parse(raw);
    if (data?.renderer !== TEXT_RENDERER || !Array.isArray(data.boxes) || data.boxes.length > 32)
      return;
    const result = new Map<string, Range>();
    const seen = new Set<number>();
    for (const row of data.boxes) {
      if (!Array.isArray(row) || row.length !== 5 || !row.every(Number.isFinite)) return;
      const [index, x, y, width, height] = row;
      const text = elements[index];
      if (
        !Number.isInteger(index) ||
        seen.has(index) ||
        text?.type !== 'text' ||
        width <= 0 ||
        height <= 0
      )
        return;
      seen.add(index);
      if (
        text.rotate ||
        text.vertical ||
        Math.abs(x - text.left) > 1 ||
        Math.abs(y - text.top) > 1 ||
        Math.abs(width - text.width) > 1 ||
        y + height <= text.top + text.height
      )
        continue;
      // Preserve the authored frame even with fractional layout rounding.
      result.set(text.id, {
        minX: Math.min(text.left, x),
        minY: Math.min(text.top, y),
        maxX: Math.max(text.left + text.width, x + width),
        maxY: y + height,
      });
    }
    return result.size ? result : undefined;
  } catch {
    // A missing or malformed optional header must leave the PNG usable.
    return;
  }
}

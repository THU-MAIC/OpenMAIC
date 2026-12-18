import type { PPTElement, PPTTableElement } from '@openmaic/dsl';
import type { FoldedWhiteboardRuntimeState } from '@/lib/whiteboard/runtime/types';
import { normalizeWhiteboardViewportRatio } from '@/lib/whiteboard/viewport';

export const TABLE_BOUNDS_HEADER = 'x-openmaic-table-bounds';
// Only trust the renderer whose table DOM and coordinate system were verified.
export const TABLE_RENDERER = '0.1.14';
type Box = { x: number; y: number; width: number; height: number };
export type TableMeasurements = ReadonlyMap<number, Box>;

// The indices refer to the exact canvas sent for this PNG. Never merge across snapshots.
export function readTableMeasurements(
  raw: string | null,
  elements: PPTElement[],
): TableMeasurements | undefined {
  if (!raw || raw.length > 2048) return;
  try {
    const data = JSON.parse(raw);
    if (data?.renderer !== TABLE_RENDERER || !Array.isArray(data.boxes) || data.boxes.length > 32)
      return;
    const result = new Map<number, Box>();
    for (const row of data.boxes) {
      if (!Array.isArray(row) || row.length !== 5 || !row.every(Number.isFinite)) return;
      const [index, x, y, width, height] = row;
      const table = elements[index];
      if (
        !Number.isInteger(index) ||
        result.has(index) ||
        table?.type !== 'table' ||
        table.rotate ||
        width <= 0 ||
        height <= 0 ||
        Math.abs(x - table.left) > 1 ||
        Math.abs(y - table.top) > 1
      )
        return;
      // A clipped or stale DOM node must not shrink the known minimum footprint.
      if (width + 1 < table.width || height + 1 < estimateTableContent(table).height) continue;
      result.set(index, { x, y, width, height });
    }
    return result;
  } catch {
    // Old services and proxies without the optional metadata still return usable PNGs.
    return;
  }
}

export function estimateTableContent(table: PPTTableElement): Box {
  const border = table.outline?.width ?? 2;
  // StaticTable has collapsed borders. Wrapping can increase this lower bound.
  const row = Math.max(table.cellMinHeight, table.cellMinHeight - 4 + border);
  return {
    x: table.left,
    y: table.top,
    width: table.width,
    height: Math.max(table.height, table.data.length * row + border),
  };
}

export function tableBounds(state: FoldedWhiteboardRuntimeState, measured?: TableMeasurements) {
  const board = state.whiteboard;
  if (!board) return;
  const width = board.viewportSize ?? 1000;
  const height = width * normalizeWhiteboardViewportRatio(board.viewportRatio ?? 0.5625);
  const bounds = [];
  for (const [index, table] of board.elements.entries()) {
    if (table.type !== 'table' || table.rotate) continue;
    const box = measured?.get(index);
    const content = box ?? estimateTableContent(table);
    const x = Math.max(0, content.x);
    const y = Math.max(0, content.y);
    const right = Math.min(width, content.x + content.width);
    const bottom = Math.min(height, content.y + content.height);
    bounds.push({
      id: table.id,
      ...(box ? { source: 'preview', renderer: TABLE_RENDERER } : { source: 'estimate' }),
      // The original frame remains in elements (or the mutation's affected.element).
      content,
      onPaper: right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null,
    });
  }
  return bounds.length ? bounds : undefined;
}

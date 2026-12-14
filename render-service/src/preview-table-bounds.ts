import type { Page } from 'puppeteer-core';
import type { SlideContent } from '@openmaic/dsl';
import manifest from '../package.json' with { type: 'json' };

// Opt-in v1 response: renderer pin plus [canvas element index, x, y, width, height].
// Use indices, never board text or IDs, in the bounded ASCII response header.
export const TABLE_BOUNDS_HEADER = 'x-openmaic-table-bounds';

export async function previewTableBounds(page: Page, canvas: SlideContent['canvas']) {
  const tables: { index: number; id: string }[] = [];
  for (const [index, element] of canvas.elements.entries()) {
    if (element.type === 'table' && !element.rotate) tables.push({ index, id: element.id });
    if (tables.length === 32) break;
  }
  if (!tables.length) return;
  const boxes = await page.evaluate(
    ({ tables, width }) => {
      const result: number[][] = [];
      for (const { index, id } of tables) {
        const layer = document.getElementById('slide-element-' + id);
        const table = layer?.querySelector('.base-element-table table');
        if (!layer || !table) continue;
        // The renderer's per-element layer spans the whole slide. Its origin
        // includes both viewport centering and fractional pixel offsets.
        const root = layer.getBoundingClientRect();
        const scale = root.width / width;
        const box = table.getBoundingClientRect();
        if (!(scale > 0 && box.width > 0 && box.height > 0)) continue;
        const coords = [box.x - root.x, box.y - root.y, box.width, box.height].map(
          (value) => Math.round((value / scale) * 100) / 100,
        );
        if (coords.every(Number.isFinite)) result.push([index, ...coords]);
      }
      return result;
    },
    { tables, width: canvas.viewportSize || 1000 },
  );
  if (!boxes.length) return;
  const header = JSON.stringify({ renderer: manifest.dependencies['@openmaic/renderer'], boxes });
  return header.length <= 2048 ? header : undefined;
}

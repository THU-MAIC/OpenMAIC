import type { Page } from 'puppeteer-core';
import type { SlideContent } from '@openmaic/dsl';
import manifest from '../package.json' with { type: 'json' };

// Opt-in v1 response: renderer pin plus [canvas element index, x, y, width, height].
// Use indices, never board text or IDs, in the bounded ASCII response header.
export const TABLE_BOUNDS_HEADER = 'x-openmaic-table-bounds';
export const TEXT_BOUNDS_HEADER = 'x-openmaic-text-bounds';

export async function previewElementBounds(
  page: Page,
  canvas: SlideContent['canvas'],
  kind: 'table' | 'text',
) {
  const targets: { index: number; id: string }[] = [];
  for (const [index, element] of canvas.elements.entries()) {
    if (element.type !== kind || element.rotate || (element.type === 'text' && element.vertical))
      continue;
    targets.push({ index, id: element.id });
    if (targets.length === 32) break;
  }
  if (!targets.length) return;
  const boxes = await page.evaluate(
    ({ targets, width, selector }) => {
      const result: number[][] = [];
      for (const { index, id } of targets) {
        const layer = document.getElementById('slide-element-' + id);
        const content = layer?.querySelector(selector);
        if (!layer || !content) continue;
        // The renderer's per-element layer spans the whole slide. Its origin
        // includes both viewport centering and fractional pixel offsets.
        const root = layer.getBoundingClientRect();
        const scale = root.width / width;
        const box = content.getBoundingClientRect();
        if (!(scale > 0 && box.width > 0 && box.height > 0)) continue;
        const coords = [box.x - root.x, box.y - root.y, box.width, box.height].map(
          (value) => Math.round((value / scale) * 100) / 100,
        );
        if (coords.every(Number.isFinite)) result.push([index, ...coords]);
      }
      return result;
    },
    {
      targets,
      width: canvas.viewportSize || 1000,
      selector:
        kind === 'table' ? '.base-element-table table' : '.base-element-text .element-content',
    },
  );
  if (!boxes.length) return;
  const header = JSON.stringify({ renderer: manifest.dependencies['@openmaic/renderer'], boxes });
  return header.length <= 2048 ? header : undefined;
}

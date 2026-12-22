import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import type { Page } from 'puppeteer-core';
import type { SlideContent } from '@openmaic/dsl';
import { previewTableBounds } from '../src/preview-table-bounds.js';

it('measures only unrotated tables in slide coordinates and skips missing nodes', async () => {
  const lookup = vi.fn((id: string) =>
    id === 'slide-element-long'
      ? {
          getBoundingClientRect: () => ({ x: 5, y: 11.25, width: 500 }),
          querySelector: (selector: string) =>
            selector === '.base-element-table table'
              ? {
                  getBoundingClientRect: () => ({ x: 55, y: 91.25, width: 361, height: 223 }),
                }
              : null,
        }
      : null,
  );
  const evaluate = vi.fn(async (fn: (args: unknown) => unknown, args: unknown) =>
    runInNewContext('(' + fn.toString() + ')(args)', {
      args,
      document: { getElementById: lookup },
    }),
  );
  const page = { evaluate } as unknown as Page;
  const canvas = {
    viewportSize: 1000,
    elements: [
      { type: 'text', id: 'label' },
      { type: 'table', id: 'long' },
      { type: 'table', id: 'missing' },
      { type: 'table', id: 'rotated', rotate: 90 },
    ],
  } as SlideContent['canvas'];
  const header = await previewTableBounds(page, canvas);
  expect(JSON.parse(header!)).toEqual({ renderer: '0.1.14', boxes: [[1, 100, 160, 722, 446]] });
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(evaluate).toHaveBeenCalledTimes(1);
  await expect(
    previewTableBounds(page, { ...canvas, elements: canvas.elements.slice(0, 1) }),
  ).resolves.toBeUndefined();
  expect(evaluate).toHaveBeenCalledTimes(1);
});

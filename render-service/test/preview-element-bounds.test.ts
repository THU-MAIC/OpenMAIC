import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import type { Page } from 'puppeteer-core';
import type { SlideContent } from '@openmaic/dsl';
import { previewElementBounds } from '../src/preview-element-bounds.js';

it.each([
  ['table', '.base-element-table table'],
  ['text', '.base-element-text .element-content'],
] as const)(
  'measures unrotated %s content at the slide scale and skips missing nodes',
  async (kind, expectedSelector) => {
    const lookup = vi.fn((id: string) =>
      id === 'slide-element-long'
        ? {
            getBoundingClientRect: () => ({ x: 5, y: 11.25, width: 500 }),
            querySelector: (selector: string) =>
              selector === expectedSelector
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
        { type: 'shape', id: 'label' },
        { type: kind, id: 'long' },
        { type: kind, id: 'missing' },
        { type: kind, id: 'rotated', rotate: 90 },
        { type: 'text', id: 'vertical', vertical: true },
      ],
    } as SlideContent['canvas'];
    const header = await previewElementBounds(page, canvas, kind);
    expect(JSON.parse(header!)).toEqual({ renderer: '0.1.14', boxes: [[1, 100, 160, 722, 446]] });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(evaluate).toHaveBeenCalledTimes(1);
    await expect(
      previewElementBounds(page, { ...canvas, elements: canvas.elements.slice(0, 1) }, kind),
    ).resolves.toBeUndefined();
    expect(evaluate).toHaveBeenCalledTimes(1);
  },
);

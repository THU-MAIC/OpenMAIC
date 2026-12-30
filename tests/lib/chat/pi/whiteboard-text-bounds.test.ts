import type { PPTTextElement } from '@openmaic/dsl';
import { describe, expect, it } from 'vitest';

import { readTextMeasurements, TEXT_RENDERER } from '@/lib/chat/pi/whiteboard-text-bounds';

function text(overrides: Partial<PPTTextElement> = {}): PPTTextElement {
  return {
    id: 'text-1',
    type: 'text',
    left: 8,
    top: 8,
    width: 200,
    height: 100,
    rotate: 0,
    content: '<p>text</p>',
    defaultFontName: 'Microsoft YaHei',
    defaultColor: '#333333',
    ...overrides,
  };
}

function header(boxes: number[][]): string {
  return JSON.stringify({ renderer: TEXT_RENDERER, boxes });
}

describe('whiteboard preview text bounds', () => {
  it('accepts an anchored box that expands the fixed frame', () => {
    expect(readTextMeasurements(header([[0, 8, 8, 200, 209]]), [text()])).toEqual(
      new Map([['text-1', { minX: 8, minY: 8, maxX: 208, maxY: 217 }]]),
    );
  });

  it('preserves the stored edges across rounding and skips shorter text independently', () => {
    const raw = header([
      [0, 8, 8, 200, 40],
      [1, 8.5, 8.5, 199.5, 209],
    ]);
    expect(readTextMeasurements(raw, [text({ id: 'short' }), text()])).toEqual(
      new Map([['text-1', { minX: 8, minY: 8, maxX: 208, maxY: 217.5 }]]),
    );
  });

  it('ignores clipped, rotated, vertical and misaligned text', () => {
    expect(readTextMeasurements(header([[0, 8, 8, 200, 99]]), [text()])).toBeUndefined();
    expect(
      readTextMeasurements(header([[0, 8, 8, 200, 209]]), [text({ rotate: 90 })]),
    ).toBeUndefined();
    expect(
      readTextMeasurements(header([[0, 8, 8, 200, 209]]), [text({ vertical: true })]),
    ).toBeUndefined();
    expect(readTextMeasurements(header([[0, 9.5, 8, 200, 209]]), [text()])).toBeUndefined();
  });

  it('rejects unknown renderer, duplicate indices and non-text targets', () => {
    expect(
      readTextMeasurements(JSON.stringify({ renderer: 'old', boxes: [] }), [text()]),
    ).toBeUndefined();
    expect(
      readTextMeasurements(
        header([
          [0, 8, 8, 200, 209],
          [0, 8, 8, 200, 209],
        ]),
        [text()],
      ),
    ).toBeUndefined();
    expect(
      readTextMeasurements(header([[0, 8, 8, 200, 209]]), [{ ...text(), type: 'table' } as never]),
    ).toBeUndefined();
  });
});

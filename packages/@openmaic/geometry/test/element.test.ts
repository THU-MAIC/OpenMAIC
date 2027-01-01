import { describe, expect, it } from 'vitest';
import type { PPTLineElement, PPTTextElement } from '@openmaic/dsl';
import {
  getElementRange,
  getLineElementPath,
  getRectRotatedRange,
  getTableSubThemeColor,
} from '../src/element.js';

function makeLine(overrides: Partial<PPTLineElement> = {}): PPTLineElement {
  return {
    id: 'line-1',
    type: 'line',
    left: 100,
    top: 50,
    width: 2,
    start: [0, 0],
    end: [40, 0],
    style: 'solid',
    color: '#000000',
    points: ['', ''],
    ...overrides,
  };
}

function makeText(overrides: Partial<PPTTextElement> = {}): PPTTextElement {
  return {
    id: 'text-1',
    type: 'text',
    left: 20,
    top: 30,
    width: 100,
    height: 50,
    rotate: 0,
    content: '<p>Hello</p>',
    defaultFontName: 'Arial',
    defaultColor: '#000000',
    ...overrides,
  };
}

describe('getRectRotatedRange', () => {
  it('returns original bounds at 0 and 180 degrees', () => {
    expect(getRectRotatedRange({ left: 10, top: 20, width: 100, height: 40, rotate: 0 })).toEqual({
      xRange: [10, 110],
      yRange: [20, 60],
    });
    const flipped = getRectRotatedRange({ left: 10, top: 20, width: 100, height: 40, rotate: 180 });
    expect(flipped.xRange[0]).toBeCloseTo(10);
    expect(flipped.xRange[1]).toBeCloseTo(110);
    expect(flipped.yRange[0]).toBeCloseTo(20);
    expect(flipped.yRange[1]).toBeCloseTo(60);
  });

  it('swaps width and height around center at 90 degrees', () => {
    const res = getRectRotatedRange({ left: 0, top: 0, width: 100, height: 50, rotate: 90 });
    expect(res.xRange[0]).toBeCloseTo(25);
    expect(res.xRange[1]).toBeCloseTo(75);
    expect(res.yRange[0]).toBeCloseTo(-25);
    expect(res.yRange[1]).toBeCloseTo(75);
  });

  it('computes exact projected extents at 45 degrees', () => {
    const res = getRectRotatedRange({ left: 0, top: 0, width: 100, height: 100, rotate: 45 });
    const halfDiag = 50 * Math.SQRT2;
    expect(res.xRange[0]).toBeCloseTo(50 - halfDiag);
    expect(res.xRange[1]).toBeCloseTo(50 + halfDiag);
    expect(res.yRange[0]).toBeCloseTo(50 - halfDiag);
    expect(res.yRange[1]).toBeCloseTo(50 + halfDiag);
  });

  it('handles zero-dimension rectangles without producing NaN', () => {
    expect(getRectRotatedRange({ left: 12, top: 34, width: 0, height: 0, rotate: 37 })).toEqual({
      xRange: [12, 12],
      yRange: [34, 34],
    });
  });
});

describe('getElementRange', () => {
  it('computes bounds for unrotated and rotated rectangular elements', () => {
    expect(getElementRange(makeText())).toEqual({ minX: 20, maxX: 120, minY: 30, maxY: 80 });
    const rotated = getElementRange(makeText({ rotate: 90 }));
    expect(rotated.minX).toBeCloseTo(45);
    expect(rotated.maxX).toBeCloseTo(95);
    expect(rotated.minY).toBeCloseTo(5);
    expect(rotated.maxY).toBeCloseTo(105);
  });

  it('computes bounds for line variants matching path precedence', () => {
    expect(getElementRange(makeLine({ start: [10, 5], end: [50, 25] }))).toEqual({
      minX: 110,
      maxX: 150,
      minY: 55,
      maxY: 75,
    });
    expect(getElementRange(makeLine({ broken: [70, -10], curve: [300, 300] }))).toEqual({
      minX: 100,
      maxX: 170,
      minY: 40,
      maxY: 50,
    });
    expect(getElementRange(makeLine({ end: [100, 20], broken2: [-20, 400] }))).toEqual({
      minX: 80,
      maxX: 200,
      minY: 50,
      maxY: 70,
    });
    expect(getElementRange(makeLine({ end: [20, 100], broken2: [400, -15] }))).toEqual({
      minX: 100,
      maxX: 120,
      minY: 35,
      maxY: 150,
    });
    expect(
      getElementRange(
        makeLine({
          cubic: [
            [-5, 20],
            [60, -15],
          ],
        }),
      ),
    ).toEqual({
      minX: 95,
      maxX: 160,
      minY: 35,
      maxY: 70,
    });
  });
});

describe('getLineElementPath', () => {
  it('generates SVG paths for straight, elbow, quadratic, and cubic lines', () => {
    expect(getLineElementPath(makeLine({ end: [40, 20] }))).toBe('M0,0 L40,20');
    expect(getLineElementPath(makeLine({ end: [40, 20], broken: [20, 0] }))).toBe(
      'M0,0 L20,0 L40,20',
    );
    expect(getLineElementPath(makeLine({ end: [100, 20], broken2: [60, 999] }))).toBe(
      'M0,0 L60,0 L60,20 100,20',
    );
    expect(getLineElementPath(makeLine({ end: [20, 100], broken2: [999, 60] }))).toBe(
      'M0,0 L0,60 L20,60 20,100',
    );
    expect(getLineElementPath(makeLine({ end: [40, 20], curve: [20, 40] }))).toBe(
      'M0,0 Q20,40 40,20',
    );
    expect(
      getLineElementPath(
        makeLine({
          end: [40, 20],
          cubic: [
            [10, 30],
            [30, -10],
          ],
        }),
      ),
    ).toBe('M0,0 C10,30 30,-10 40,20');
  });
});

describe('getTableSubThemeColor', () => {
  it('returns 30% and 10% translucent rgba shades of the primary theme color', () => {
    expect(getTableSubThemeColor('#336699')).toEqual([
      'rgba(51, 102, 153, 0.3)',
      'rgba(51, 102, 153, 0.1)',
    ]);
  });
});

import type { PPTElement } from '@openmaic/dsl';
import { getElementRange } from '@openmaic/renderer';

/**
 * Pure canvas-space geometry utilities for alignment guides, hit-testing,
 * and coordinate scaling.
 */

export { getElementRange };

/** Fixed-axis alignment guide value and the perpendicular span it covers. */
export interface AlignLine {
  value: number;
  range: [number, number];
}

/** Axis-aligned bounding rectangle in canvas coordinates. */
export interface ElementRange {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function evalQuadratic1D(p0: number, p1: number, p2: number, t: number): number {
  const u = 1 - t;
  return u * u * p0 + 2 * u * t * p1 + t * t * p2;
}

function evalCubic1D(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

function quadraticAxisBounds(p0: number, p1: number, p2: number): [number, number] {
  let min = Math.min(p0, p2);
  let max = Math.max(p0, p2);
  const denom = p0 - 2 * p1 + p2;
  if (denom !== 0) {
    const t = (p0 - p1) / denom;
    if (t > 0 && t < 1) {
      const value = evalQuadratic1D(p0, p1, p2, t);
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  return [min, max];
}

function cubicAxisBounds(p0: number, p1: number, p2: number, p3: number): [number, number] {
  let min = Math.min(p0, p3);
  let max = Math.max(p0, p3);

  // Derivative B'(t) = 3(a*t^2 + 2*b*t + c) = 0
  const a = -p0 + 3 * p1 - 3 * p2 + p3;
  const b = 2 * (p0 - 2 * p1 + p2);
  const c = p1 - p0;

  const sample = (t: number) => {
    if (t <= 0 || t >= 1) return;
    const value = evalCubic1D(p0, p1, p2, p3, t);
    min = Math.min(min, value);
    max = Math.max(max, value);
  };

  if (a === 0) {
    if (b !== 0) sample(-c / b);
    return [min, max];
  }

  const disc = b * b - 4 * a * c;
  if (disc < 0) return [min, max];

  const sqrtDisc = Math.sqrt(disc);
  sample((-b - sqrtDisc) / (2 * a));
  if (sqrtDisc !== 0) sample((-b + sqrtDisc) / (2 * a));
  return [min, max];
}

function mergeElementRanges(
  elements: readonly PPTElement[],
  measure: (element: PPTElement) => ElementRange,
): ElementRange {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const element of elements) {
    const bounds = measure(element);
    if (bounds.minX < minX) minX = bounds.minX;
    if (bounds.maxX > maxX) maxX = bounds.maxX;
    if (bounds.minY < minY) minY = bounds.minY;
    if (bounds.maxY > maxY) maxY = bounds.maxY;
  }

  return { minX, maxX, minY, maxY };
}

/** Conservative bounds for marquee selection and multi-element drags. */
export const getEditingElementRange = getElementRange;

/**
 * Tight visual bounding box used for alignment guides. Curved lines compute
 * exact Bezier curve extrema rather than their wider control-point hull.
 */
export function getVisualElementRange(element: PPTElement): ElementRange {
  if (element.type !== 'line' || element.broken || element.broken2) {
    return getElementRange(element);
  }

  const [sx, sy] = element.start;
  const [ex, ey] = element.end;
  let xBounds: [number, number] = [Math.min(sx, ex), Math.max(sx, ex)];
  let yBounds: [number, number] = [Math.min(sy, ey), Math.max(sy, ey)];

  if (element.curve) {
    xBounds = quadraticAxisBounds(sx, element.curve[0], ex);
    yBounds = quadraticAxisBounds(sy, element.curve[1], ey);
  } else if (element.cubic) {
    const [c1, c2] = element.cubic;
    xBounds = cubicAxisBounds(sx, c1[0], c2[0], ex);
    yBounds = cubicAxisBounds(sy, c1[1], c2[1], ey);
  }

  return {
    minX: element.left + xBounds[0],
    maxX: element.left + xBounds[1],
    minY: element.top + yBounds[0],
    maxY: element.top + yBounds[1],
  };
}

/** Union bounding box of elements in canvas coordinates. */
export function getElementListRange(elements: PPTElement[]): ElementRange {
  return mergeElementRanges(elements, getElementRange);
}

/** Union bounding box of elements using editing-surface bounds. */
export function getEditingElementListRange(elements: PPTElement[]): ElementRange {
  return mergeElementRanges(elements, getEditingElementRange);
}

/** Merge alignment guide lines that share the same coordinate value. */
export function uniqAlignLines(lines: AlignLine[]): AlignLine[] {
  const byValue = new Map<number, AlignLine>();
  for (const line of lines) {
    const existing = byValue.get(line.value);
    if (!existing) {
      byValue.set(line.value, line);
    } else {
      byValue.set(line.value, {
        value: line.value,
        range: [
          Math.min(existing.range[0], line.range[0]),
          Math.max(existing.range[1], line.range[1]),
        ],
      });
    }
  }
  return Array.from(byValue.values());
}

/** Convert screen pixels into canvas units at the given zoom scale. */
export function pxToCanvas(pixels: number, scale: number): number {
  return pixels / scale;
}

/** Convert canvas units into screen pixels at the given zoom scale. */
export function canvasToPx(units: number, scale: number): number {
  return units * scale;
}

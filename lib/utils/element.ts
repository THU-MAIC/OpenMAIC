import { nanoid } from 'nanoid';
import type { PPTElement, PPTLineElement, Slide } from '@openmaic/dsl';
import {
  getElementRange,
  getLineElementPath,
  getRectRotatedRange,
  getTableSubThemeColor,
  type RotatedRectBoundsInput,
} from '@openmaic/geometry';

export { getElementRange, getLineElementPath, getRectRotatedRange, getTableSubThemeColor };

type IdRemap = Record<string, string>;

export interface AlignLine {
  value: number;
  range: [number, number];
}

/**
 * Compute how far a rectangle's top-left bounding corner shifts after rotation.
 */
export function getRectRotatedOffset(element: RotatedRectBoundsInput): {
  offsetX: number;
  offsetY: number;
} {
  const { xRange, yRange } = getRectRotatedRange(element);
  return {
    offsetX: xRange[0] - element.left,
    offsetY: yRange[0] - element.top,
  };
}

/**
 * Compute the enclosing axis-aligned bounds across a list of slide elements.
 */
export function getElementListRange(elementList: readonly PPTElement[]): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const element of elementList) {
    const bounds = getElementRange(element);
    if (bounds.minX < minX) minX = bounds.minX;
    if (bounds.maxX > maxX) maxX = bounds.maxX;
    if (bounds.minY < minY) minY = bounds.minY;
    if (bounds.maxY > maxY) maxY = bounds.maxY;
  }

  return { minX, maxX, minY, maxY };
}

/**
 * Compute the straight-line Euclidean distance between a line element's endpoints.
 */
export function getLineElementLength(element: PPTLineElement): number {
  return Math.hypot(element.end[0] - element.start[0], element.end[1] - element.start[1]);
}

/**
 * Merge alignment snap lines sharing the same coordinate in linear time,
 * preserving first-seen order and expanding each entry to its outer range.
 */
export function uniqAlignLines(lines: readonly AlignLine[]): AlignLine[] {
  const merged = new Map<number, AlignLine>();
  for (const line of lines) {
    const prev = merged.get(line.value);
    if (!prev) {
      merged.set(line.value, line);
    } else {
      merged.set(line.value, {
        value: line.value,
        range: [Math.min(prev.range[0], line.range[0]), Math.max(prev.range[1], line.range[1])],
      });
    }
  }
  return Array.from(merged.values());
}

/**
 * Generate a mapping from each existing slide ID to a fresh unique ID.
 */
export function createSlideIdMap(slides: readonly Slide[]): IdRemap {
  const slideIdMap: IdRemap = {};
  for (const slide of slides) {
    slideIdMap[slide.id] = nanoid(10);
  }
  return slideIdMap;
}

/**
 * Generate fresh element and group IDs while keeping elements that shared a
 * groupId paired under a single newly generated groupId.
 */
export function createElementIdMap(elements: readonly PPTElement[]): {
  groupIdMap: IdRemap;
  elIdMap: IdRemap;
} {
  const groupIdMap: IdRemap = {};
  const elIdMap: IdRemap = {};

  for (const element of elements) {
    if (element.groupId && !groupIdMap[element.groupId]) {
      groupIdMap[element.groupId] = nanoid(10);
    }
    elIdMap[element.id] = nanoid(10);
  }

  return { groupIdMap, elIdMap };
}

/**
 * Return whether an element's vertical bounds sit fully inside its scroll container.
 */
export function isElementInViewport(element: HTMLElement, parent: HTMLElement): boolean {
  const elementRect = element.getBoundingClientRect();
  const parentRect = parent.getBoundingClientRect();
  return elementRect.top >= parentRect.top && elementRect.bottom <= parentRect.bottom;
}

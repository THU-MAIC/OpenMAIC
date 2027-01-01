import tinycolor from 'tinycolor2';
import type { PPTElement, PPTLineElement } from '@openmaic/dsl';

export interface RotatedRectBoundsInput {
  left: number;
  top: number;
  width: number;
  height: number;
  rotate: number;
}

export interface AxisAlignedRange {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

const DEFAULT_LINE_START: readonly [number, number] = [0, 0];
const DEFAULT_LINE_END: readonly [number, number] = [100, 100];

/**
 * Compute the axis-aligned X/Y projection of a rectangle rotated around its center.
 */
export function getRectRotatedRange(element: RotatedRectBoundsInput): {
  xRange: [number, number];
  yRange: [number, number];
} {
  const { left, top, width, height, rotate = 0 } = element;
  const centerX = left + width / 2;
  const centerY = top + height / 2;
  const halfW = width / 2;
  const halfH = height / 2;

  const radians = (rotate * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(radians));
  const absSin = Math.abs(Math.sin(radians));

  const extentX = halfW * absCos + halfH * absSin;
  const extentY = halfW * absSin + halfH * absCos;

  return {
    xRange: [centerX - extentX, centerX + extentX],
    yRange: [centerY - extentY, centerY + extentY],
  };
}

/**
 * Choose horizontal vs. vertical routing for double-elbow connectors solely from
 * the endpoint offsets so moving the control point never flips orientation.
 */
function prefersHorizontalElbow(
  start: readonly [number, number],
  end: readonly [number, number],
): boolean {
  return Math.max(start[0], end[0]) >= Math.max(start[1], end[1]);
}

function normalizeLineEndpoints(element: PPTLineElement): {
  start: [number, number];
  end: [number, number];
} {
  const start: [number, number] = Array.isArray(element.start)
    ? [element.start[0], element.start[1]]
    : [DEFAULT_LINE_START[0], DEFAULT_LINE_START[1]];
  const end: [number, number] = Array.isArray(element.end)
    ? [element.end[0], element.end[1]]
    : [DEFAULT_LINE_END[0], DEFAULT_LINE_END[1]];
  return { start, end };
}

function getLineBounds(element: PPTLineElement): AxisAlignedRange {
  const { start, end } = normalizeLineEndpoints(element);
  const xs = [start[0], end[0]];
  const ys = [start[1], end[1]];

  // Match getLineElementPath variant precedence: Bezier hulls bound curves
  // conservatively while elbow variants include only active bend coordinates.
  if (element.broken) {
    xs.push(element.broken[0]);
    ys.push(element.broken[1]);
  } else if (element.broken2) {
    if (prefersHorizontalElbow(start, end)) {
      xs.push(element.broken2[0]);
    } else {
      ys.push(element.broken2[1]);
    }
  } else if (element.curve) {
    xs.push(element.curve[0]);
    ys.push(element.curve[1]);
  } else if (element.cubic) {
    xs.push(element.cubic[0][0], element.cubic[1][0]);
    ys.push(element.cubic[0][1], element.cubic[1][1]);
  }

  return {
    minX: element.left + Math.min(...xs),
    maxX: element.left + Math.max(...xs),
    minY: element.top + Math.min(...ys),
    maxY: element.top + Math.max(...ys),
  };
}

/**
 * Compute the axis-aligned canvas bounding box for any slide element.
 */
export function getElementRange(element: PPTElement): AxisAlignedRange {
  if (element.type === 'line') {
    return getLineBounds(element);
  }

  if ('rotate' in element && element.rotate) {
    const { xRange, yRange } = getRectRotatedRange({
      left: element.left,
      top: element.top,
      width: element.width,
      height: element.height,
      rotate: element.rotate,
    });
    return {
      minX: xRange[0],
      maxX: xRange[1],
      minY: yRange[0],
      maxY: yRange[1],
    };
  }

  return {
    minX: element.left,
    maxX: element.left + element.width,
    minY: element.top,
    maxY: element.top + element.height,
  };
}

/**
 * Derive two translucent tint shades from a table's primary theme color
 * for alternating data rows (30% and 10% opacity).
 */
export function getTableSubThemeColor(themeColor: string): [string, string] {
  const strongTint = tinycolor(themeColor).setAlpha(0.3).toRgbString();
  const lightTint = tinycolor(themeColor).setAlpha(0.1).toRgbString();
  return [strongTint, lightTint];
}

/**
 * Build the local-space SVG path string for a slide line or connector element.
 */
export function getLineElementPath(element: PPTLineElement): string {
  const { start, end } = normalizeLineEndpoints(element);
  const startCoord = `${start[0]},${start[1]}`;
  const endCoord = `${end[0]},${end[1]}`;

  if (element.broken) {
    return `M${startCoord} L${element.broken[0]},${element.broken[1]} L${endCoord}`;
  }

  if (element.broken2) {
    if (prefersHorizontalElbow(start, end)) {
      const midX = element.broken2[0];
      return `M${startCoord} L${midX},${start[1]} L${midX},${end[1]} ${endCoord}`;
    }
    const midY = element.broken2[1];
    return `M${startCoord} L${start[0]},${midY} L${end[0]},${midY} ${endCoord}`;
  }

  if (element.curve) {
    return `M${startCoord} Q${element.curve[0]},${element.curve[1]} ${endCoord}`;
  }

  if (element.cubic) {
    const [ctrl1, ctrl2] = element.cubic;
    return `M${startCoord} C${ctrl1[0]},${ctrl1[1]} ${ctrl2[0]},${ctrl2[1]} ${endCoord}`;
  }

  return `M${startCoord} L${endCoord}`;
}

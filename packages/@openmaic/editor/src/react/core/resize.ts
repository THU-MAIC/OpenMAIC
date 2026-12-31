import { elementMinSize } from '@openmaic/dsl';
import type { PPTElement, PPTLineElement, PPTShapeElement } from '@openmaic/dsl';
import { canRecomputeShapeFormula, isValidGeneratedShapePath } from '../shape/ooxmlPresets';
import type { ShapePathFormulaMap } from '../shape/types';
import type { SnappingOptions } from '../types';
import { resolveSnapping } from './drag';
import { buildAlignLines, snapRange, type Guide } from './snapping';

/**
 * Store-free geometry kernel for eight-handle box resizing, rotation-aware
 * handle placement, cursor mapping, and shape/table resize normalization.
 */

export type PPTBoxElement = Exclude<PPTElement, PPTLineElement>;

export type ResizeHandle =
  | 'left-top'
  | 'top'
  | 'right-top'
  | 'left'
  | 'right'
  | 'left-bottom'
  | 'bottom'
  | 'right-bottom';

export const RESIZE_HANDLES: readonly ResizeHandle[] = [
  'left-top',
  'top',
  'right-top',
  'left',
  'right',
  'left-bottom',
  'bottom',
  'right-bottom',
];

const CORNER_HANDLES: readonly ResizeHandle[] = [
  'left-top',
  'right-top',
  'left-bottom',
  'right-bottom',
];

export const OPPOSITE_HANDLE: Record<ResizeHandle, ResizeHandle> = {
  'left-top': 'right-bottom',
  top: 'bottom',
  'right-top': 'left-bottom',
  left: 'right',
  right: 'left',
  'left-bottom': 'right-top',
  bottom: 'top',
  'right-bottom': 'left-top',
};

interface BoxFrame {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface CanvasPoint {
  left: number;
  top: number;
}

interface HandleAxisDescriptor {
  readonly xDir: -1 | 0 | 1;
  readonly yDir: -1 | 0 | 1;
}

const HANDLE_AXES: Record<ResizeHandle, HandleAxisDescriptor> = {
  'left-top': { xDir: -1, yDir: -1 },
  top: { xDir: 0, yDir: -1 },
  'right-top': { xDir: 1, yDir: -1 },
  left: { xDir: -1, yDir: 0 },
  right: { xDir: 1, yDir: 0 },
  'left-bottom': { xDir: -1, yDir: 1 },
  bottom: { xDir: 0, yDir: 1 },
  'right-bottom': { xDir: 1, yDir: 1 },
};

const DEG_TO_RAD = Math.PI / 180;

/**
 * Compute canvas-space positions of all eight resize handles on a box rotated
 * clockwise by `angle` degrees around its center.
 */
export function getRotateElementPoints(
  box: BoxFrame,
  angle: number,
): Record<ResizeHandle, CanvasPoint> {
  const halfW = box.width / 2;
  const halfH = box.height / 2;
  const centerX = box.left + halfW;
  const centerY = box.top + halfH;
  const rad = angle * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const rotateOffset = (dx: number, dy: number): CanvasPoint => ({
    left: centerX + dx * cos - dy * sin,
    top: centerY + dx * sin + dy * cos,
  });

  return {
    'left-top': rotateOffset(-halfW, -halfH),
    top: rotateOffset(0, -halfH),
    'right-top': rotateOffset(halfW, -halfH),
    right: rotateOffset(halfW, 0),
    'right-bottom': rotateOffset(halfW, halfH),
    bottom: rotateOffset(0, halfH),
    'left-bottom': rotateOffset(-halfW, halfH),
    left: rotateOffset(-halfW, 0),
  };
}

export type ResizeCursor = 'nwse-resize' | 'ns-resize' | 'nesw-resize' | 'ew-resize';

const CURSOR_RING: readonly ResizeCursor[] = [
  'nwse-resize',
  'ns-resize',
  'nesw-resize',
  'ew-resize',
];

const HANDLE_BASE_CURSOR_INDEX: Record<ResizeHandle, number> = {
  'left-top': 0,
  'right-bottom': 0,
  top: 1,
  bottom: 1,
  'right-top': 2,
  'left-bottom': 2,
  left: 3,
  right: 3,
};

/** Select the CSS resize cursor matching a handle's rotated screen orientation. */
export function getResizeCursor(handle: ResizeHandle, rotate: number): ResizeCursor {
  const normalized = ((rotate % 180) + 180) % 180;
  const step = Math.ceil((normalized - 22.5) / 45) & 3;
  return CURSOR_RING[(HANDLE_BASE_CURSOR_INDEX[handle] + step) & 3];
}

/** Return the active resize handles supported by the given box element kind. */
export function getResizeHandles(element: PPTBoxElement): readonly ResizeHandle[] {
  if (element.type === 'code') return [];
  if (element.type === 'text') {
    return element.vertical ? ['top', 'bottom'] : ['left', 'right'];
  }
  if (element.type === 'video') return CORNER_HANDLES;
  return RESIZE_HANDLES;
}

export interface ResizeInput {
  element: PPTBoxElement;
  handle: ResizeHandle;
  others: PPTElement[];
  viewport: { width: number; height: number };
  deltaCanvas: { x: number; y: number };
  aspectModifier?: boolean;
  snapping?: boolean | SnappingOptions;
  shapePathFormulas?: ShapePathFormulaMap;
}

export interface ResizeResult {
  props: {
    left: number;
    top: number;
    width: number;
    height: number;
    cellMinHeight?: number;
    path?: string;
    viewBox?: PPTShapeElement['viewBox'];
  };
  guides: Guide[];
}

function clampAxisSize(
  candidate: number,
  axis: 'width' | 'height',
  minSize: number,
  aspectRatio: number,
  lockAspect: boolean,
): number {
  if (!lockAspect) return Math.max(minSize, candidate);
  const minWidth = aspectRatio > 1 ? minSize * aspectRatio : minSize;
  const minHeight = aspectRatio < 1 ? minSize / aspectRatio : minSize;
  return Math.max(axis === 'width' ? minWidth : minHeight, candidate);
}

function applyShapeFormulaResize(
  element: PPTBoxElement,
  props: ResizeResult['props'],
  shapePathFormulas: ShapePathFormulaMap | undefined,
): ResizeResult['props'] {
  if (element.type !== 'shape' || !element.pathFormula) return props;
  const formula = shapePathFormulas?.[element.pathFormula];
  if (!canRecomputeShapeFormula(element, formula, props.width, props.height)) {
    // Keep stored path + viewBox intact for lossless affine scaling on legacy shapes.
    return props;
  }

  let nextPath: string;
  try {
    nextPath = formula!.formula(props.width, props.height, element.keypoints);
  } catch {
    return props;
  }
  if (!isValidGeneratedShapePath(nextPath)) return props;

  return {
    ...props,
    viewBox: [props.width, props.height],
    path: nextPath,
  };
}

function applyTableHeightResize(
  element: PPTBoxElement,
  props: ResizeResult['props'],
): ResizeResult['props'] {
  if (element.type !== 'table' || props.height === element.height) return props;
  const rowCount = Math.max(1, Array.isArray(element.data) ? element.data.length : 0);
  const baseCellHeight = Number.isFinite(element.cellMinHeight) ? element.cellMinHeight : 40;
  return {
    ...props,
    cellMinHeight: Math.max(36, baseCellHeight + (props.height - element.height) / rowCount),
  };
}

function finalizeResizeProps(
  element: PPTBoxElement,
  box: BoxFrame,
  shapePathFormulas: ShapePathFormulaMap | undefined,
): ResizeResult['props'] {
  const withShape = applyShapeFormulaResize(element, box, shapePathFormulas);
  return applyTableHeightResize(element, withShape);
}

function applyHandleDelta(
  origin: BoxFrame,
  axis: HandleAxisDescriptor,
  dx: number,
  dy: number,
  minSize: number,
  aspectRatio: number,
  lockAspect: boolean,
): BoxFrame {
  const width =
    axis.xDir !== 0
      ? clampAxisSize(origin.width + axis.xDir * dx, 'width', minSize, aspectRatio, lockAspect)
      : origin.width;
  const height =
    axis.yDir !== 0
      ? clampAxisSize(origin.height + axis.yDir * dy, 'height', minSize, aspectRatio, lockAspect)
      : origin.height;
  const left = axis.xDir === -1 ? origin.left - (width - origin.width) : origin.left;
  const top = axis.yDir === -1 ? origin.top - (height - origin.height) : origin.top;
  return { left, top, width, height };
}

/**
 * Compute the next box geometry and snap guides for a single resize drag tick.
 * Deltas are always relative to the element's initial geometry at drag start.
 */
export function computeResize(input: ResizeInput): ResizeResult {
  const {
    element,
    handle,
    others,
    viewport,
    deltaCanvas,
    aspectModifier,
    snapping,
    shapePathFormulas,
  } = input;

  const origin: BoxFrame = {
    left: element.left,
    top: element.top,
    width: element.width,
    height: element.height,
  };
  const rotate = element.rotate || 0;
  const axis = HANDLE_AXES[handle];
  const isCorner = axis.xDir !== 0 && axis.yDir !== 0;
  const lockAspect =
    element.type === 'video' ||
    Boolean(aspectModifier) ||
    ('fixedRatio' in element && Boolean(element.fixedRatio));
  const aspectRatio = origin.width / origin.height;
  const minSize = elementMinSize(element.type);
  const aspectSign = (axis.xDir * axis.yDir) as 1 | -1;

  if (rotate) {
    const rad = rotate * DEG_TO_RAD;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const localDx = cos * deltaCanvas.x + sin * deltaCanvas.y;
    const localDy =
      lockAspect && isCorner
        ? (aspectSign * localDx) / aspectRatio
        : cos * deltaCanvas.y - sin * deltaCanvas.x;

    const resized = applyHandleDelta(
      origin,
      axis,
      localDx,
      localDy,
      minSize,
      aspectRatio,
      lockAspect,
    );

    const anchorHandle = OPPOSITE_HANDLE[handle];
    const originAnchor = getRotateElementPoints(origin, rotate)[anchorHandle];
    const nextAnchor = getRotateElementPoints(resized, rotate)[anchorHandle];
    const corrected: BoxFrame = {
      ...resized,
      left: resized.left - (nextAnchor.left - originAnchor.left),
      top: resized.top - (nextAnchor.top - originAnchor.top),
    };

    return {
      props: finalizeResizeProps(element, corrected, shapePathFormulas),
      guides: [],
    };
  }

  let moveX = deltaCanvas.x;
  let moveY = lockAspect && isCorner ? (aspectSign * moveX) / aspectRatio : deltaCanvas.y;
  let guides: Guide[] = [];

  const snapConfig = resolveSnapping(snapping);
  if (snapConfig) {
    const snapCandidates = others.filter((el) => el.type !== 'line' && !(el.rotate ?? 0));
    const alignLines = buildAlignLines(snapCandidates, viewport, snapConfig.opts);
    const probeX = axis.xDir === 1 ? origin.left + origin.width + moveX : origin.left + moveX;
    const probeY = axis.yDir === 1 ? origin.top + origin.height + moveY : origin.top + moveY;

    const snapped = snapRange(
      { minX: probeX, maxX: probeX, minY: probeY, maxY: probeY },
      {
        vertical: axis.xDir === 0 ? [] : alignLines.vertical,
        horizontal: axis.yDir === 0 ? [] : alignLines.horizontal,
      },
      snapConfig.range,
    );

    guides = snapped.guides;
    moveX += snapped.dx;
    moveY += snapped.dy;

    if (lockAspect && isCorner) {
      if (snapped.dy !== 0) moveX = aspectSign * moveY * aspectRatio;
      else moveY = (aspectSign * moveX) / aspectRatio;
    }
  }

  const nextBox = applyHandleDelta(origin, axis, moveX, moveY, minSize, aspectRatio, lockAspect);
  return {
    props: finalizeResizeProps(element, nextBox, shapePathFormulas),
    guides,
  };
}

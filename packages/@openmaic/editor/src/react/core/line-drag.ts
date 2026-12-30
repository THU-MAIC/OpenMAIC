import type { PPTElement, PPTLineElement } from '@openmaic/dsl';
import type { LineHandle } from '../types';

/**
 * Store-free geometry kernel for dragging line endpoints and curve/elbow
 * control handles in canvas coordinates.
 */

const ENDPOINT_SNAP_TOLERANCE = 8;

export interface LineSnapPoint {
  readonly x: number;
  readonly y: number;
}

export interface LineDragInput {
  element: PPTLineElement;
  handle: LineHandle;
  deltaCanvas: { x: number; y: number };
  snapPoints?: readonly LineSnapPoint[];
}

export interface LineDragResult {
  props: {
    left: number;
    top: number;
    start: [number, number];
    end: [number, number];
  } & Partial<Pick<PPTLineElement, 'broken' | 'broken2' | 'curve' | 'cubic'>>;
}

interface MutablePoint {
  x: number;
  y: number;
}

function snapCoordinate(value: number, target: number): number {
  return Math.abs(value - target) < ENDPOINT_SNAP_TOLERANCE ? target : value;
}

function snapToAxisTargets(point: MutablePoint, targets: readonly MutablePoint[]): void {
  for (const target of targets) {
    point.x = snapCoordinate(point.x, target.x);
    point.y = snapCoordinate(point.y, target.y);
  }
}

function findMatchingAnchor(
  point: MutablePoint,
  anchors: readonly LineSnapPoint[] | undefined,
): LineSnapPoint | null {
  if (!anchors) return null;
  for (const anchor of anchors) {
    if (
      Math.abs(anchor.x - point.x) < ENDPOINT_SNAP_TOLERANCE &&
      Math.abs(anchor.y - point.y) < ENDPOINT_SNAP_TOLERANCE
    ) {
      return anchor;
    }
  }
  return null;
}

/**
 * Collect candidate snap anchors (edge midpoints followed by corners) from all
 * unrotated non-line sibling elements.
 */
export function getLineSnapPoints(
  elements: readonly PPTElement[],
  excludeId?: string,
): LineSnapPoint[] {
  const anchors: LineSnapPoint[] = [];
  for (const element of elements) {
    if (element.id === excludeId || element.type === 'line' || element.rotate) continue;
    const right = element.left + element.width;
    const bottom = element.top + element.height;
    const midX = element.left + element.width / 2;
    const midY = element.top + element.height / 2;

    anchors.push(
      { x: midX, y: element.top },
      { x: midX, y: bottom },
      { x: element.left, y: midY },
      { x: right, y: midY },
      { x: element.left, y: element.top },
      { x: right, y: element.top },
      { x: element.left, y: bottom },
      { x: right, y: bottom },
    );
  }
  return anchors;
}

export function computeLineDrag(input: LineDragInput): LineDragResult {
  const { element, handle, deltaCanvas, snapPoints } = input;
  const originX = element.left;
  const originY = element.top;

  const startAbs: MutablePoint = {
    x: originX + element.start[0],
    y: originY + element.start[1],
  };
  const endAbs: MutablePoint = {
    x: originX + element.end[0],
    y: originY + element.end[1],
  };

  const singleControl = element.broken || element.broken2 || element.curve || [0, 0];
  const ctrlAbs: MutablePoint = {
    x: originX + singleControl[0],
    y: originY + singleControl[1],
  };

  const [rawC1, rawC2] = element.cubic || [
    [0, 0],
    [0, 0],
  ];
  const c1Abs: MutablePoint = { x: originX + rawC1[0], y: originY + rawC1[1] };
  const c2Abs: MutablePoint = { x: originX + rawC2[0], y: originY + rawC2[1] };

  if (handle === 'start' || handle === 'end') {
    const moving = handle === 'start' ? startAbs : endAbs;
    const fixed = handle === 'start' ? endAbs : startAbs;
    moving.x += deltaCanvas.x;
    moving.y += deltaCanvas.y;
    snapToAxisTargets(moving, [fixed]);
    const anchor = findMatchingAnchor(moving, snapPoints);
    if (anchor) {
      moving.x = anchor.x;
      moving.y = anchor.y;
    }
  } else if (handle === 'ctrl') {
    ctrlAbs.x += deltaCanvas.x;
    ctrlAbs.y += deltaCanvas.y;
    snapToAxisTargets(ctrlAbs, [startAbs, endAbs]);
    const midX = (startAbs.x + endAbs.x) / 2;
    const midY = (startAbs.y + endAbs.y) / 2;
    if (
      Math.abs(ctrlAbs.x - midX) < ENDPOINT_SNAP_TOLERANCE &&
      Math.abs(ctrlAbs.y - midY) < ENDPOINT_SNAP_TOLERANCE
    ) {
      ctrlAbs.x = midX;
      ctrlAbs.y = midY;
    }
  } else if (handle === 'ctrl1' || handle === 'ctrl2') {
    const activeCtrl = handle === 'ctrl1' ? c1Abs : c2Abs;
    activeCtrl.x += deltaCanvas.x;
    activeCtrl.y += deltaCanvas.y;
    snapToAxisTargets(activeCtrl, [startAbs, endAbs]);
  }

  const minX = Math.min(startAbs.x, endAbs.x);
  const minY = Math.min(startAbs.y, endAbs.y);
  const spanX = Math.max(startAbs.x, endAbs.x) - minX;
  const spanY = Math.max(startAbs.y, endAbs.y) - minY;

  const start: [number, number] = [
    startAbs.x > endAbs.x ? spanX : 0,
    startAbs.y > endAbs.y ? spanY : 0,
  ];
  const end: [number, number] = [
    startAbs.x > endAbs.x ? 0 : spanX,
    startAbs.y > endAbs.y ? 0 : spanY,
  ];

  const props: LineDragResult['props'] = {
    left: minX,
    top: minY,
    start,
    end,
  };

  if (handle === 'start' || handle === 'end') {
    const midpoint: [number, number] = [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2];
    if (element.broken) props.broken = [midpoint[0], midpoint[1]];
    if (element.curve) props.curve = [midpoint[0], midpoint[1]];
    if (element.broken2) props.broken2 = [midpoint[0], midpoint[1]];
    if (element.cubic) {
      props.cubic = [
        [midpoint[0], midpoint[1]],
        [midpoint[0], midpoint[1]],
      ];
    }
  } else if (handle === 'ctrl') {
    const localX = ctrlAbs.x - minX;
    const localY = ctrlAbs.y - minY;
    if (element.broken) props.broken = [localX, localY];
    if (element.curve) props.curve = [localX, localY];
    if (element.broken2) {
      props.broken2 = spanX >= spanY ? [localX, element.broken2[1]] : [element.broken2[0], localY];
    }
  } else if (element.cubic) {
    props.cubic = [
      [c1Abs.x - minX, c1Abs.y - minY],
      [c2Abs.x - minX, c2Abs.y - minY],
    ];
  }

  return { props };
}

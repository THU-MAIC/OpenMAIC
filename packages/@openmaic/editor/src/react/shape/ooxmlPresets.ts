import { ShapePathFormulasKeys, type PPTShapeElement } from '@openmaic/dsl';
import type { ShapePathFormula, ShapePathFormulaMap } from './types';

const EPS = 1e-6;
const OOXML_DEGREE_UNIT = 60_000;
const FULL_CIRCLE_OOXML = 360 * OOXML_DEGREE_UNIT;

function formatCoord(n: number): string {
  if (!Number.isFinite(n)) {
    throw new RangeError(`Non-finite geometry coordinate: ${n}`);
  }
  const rounded = Math.abs(n) < 1e-9 ? 0 : Math.round(n * 1000) / 1000;
  return String(rounded === 0 ? 0 : rounded);
}

/** Convert an OOXML geometric-ray angle (radians) to an ellipse parametric angle. */
function rayToEllipseParam(rayRad: number, wR: number, hR: number): number {
  return Math.atan2(wR * Math.sin(rayRad), hR * Math.cos(rayRad));
}

export type OoxmlToken = string | number;

export type OoxmlPathCommand =
  | { op: 'moveTo'; x: OoxmlToken; y: OoxmlToken }
  | { op: 'lnTo'; x: OoxmlToken; y: OoxmlToken }
  | { op: 'arcTo'; wR: OoxmlToken; hR: OoxmlToken; stAng: OoxmlToken; swAng: OoxmlToken }
  | { op: 'quadBezTo'; cx: OoxmlToken; cy: OoxmlToken; x: OoxmlToken; y: OoxmlToken }
  | {
      op: 'cubicBezTo';
      x1: OoxmlToken;
      y1: OoxmlToken;
      x2: OoxmlToken;
      y2: OoxmlToken;
      x: OoxmlToken;
      y: OoxmlToken;
    }
  | { op: 'close' };

export interface OoxmlPresetDefinition {
  readonly avLst?: Readonly<Record<string, number>>;
  readonly gdLst?: ReadonlyArray<readonly [string, string]>;
  readonly pathLst: readonly OoxmlPathCommand[];
}

export interface GeneratedShapeGeometry {
  path: string;
  viewBox: [number, number];
}

/**
 * Evaluate a declarative ECMA-376 Part 1 (ISO/IEC 29500-1 §20.1.9) DrawingML
 * preset definition into an SVG path string in coordinate space [0, w] x [0, h].
 */
export function evaluateOoxmlPreset(
  presetDef: OoxmlPresetDefinition,
  width: number,
  height: number,
  rawAdjustments: Readonly<Record<string, number>> = {},
): GeneratedShapeGeometry {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Invalid box dimensions: ${width}x${height}`);
  }

  const ss = Math.min(width, height);
  const ls = Math.max(width, height);

  const env = new Map<string, number>([
    ['l', 0],
    ['t', 0],
    ['r', width],
    ['b', height],
    ['w', width],
    ['h', height],
    ['wd2', width / 2],
    ['hd2', height / 2],
    ['wd4', width / 4],
    ['hd4', height / 4],
    ['hc', width / 2],
    ['vc', height / 2],
    ['ss', ss],
    ['ls', ls],
    ['ssd2', ss / 2],
    ['ssd4', ss / 4],
    ['cd2', 180 * OOXML_DEGREE_UNIT],
    ['cd4', 90 * OOXML_DEGREE_UNIT],
    ['3cd4', 270 * OOXML_DEGREE_UNIT],
    ['cd8', 45 * OOXML_DEGREE_UNIT],
    ['pos360', FULL_CIRCLE_OOXML],
    ['neg360', -FULL_CIRCLE_OOXML],
  ]);

  for (const [name, defaultVal] of Object.entries(presetDef.avLst ?? {})) {
    const provided = rawAdjustments[name];
    env.set(name, Number.isFinite(provided) ? provided : defaultVal);
  }

  const resolveVal = (token: OoxmlToken): number => {
    if (typeof token === 'number') return token;
    const hit = env.get(token);
    if (hit !== undefined) return hit;
    const parsed = Number(token);
    if (Number.isFinite(parsed)) return parsed;
    throw new Error(`Unknown ECMA-376 guide variable: "${token}"`);
  };

  for (const [name, expr] of presetDef.gdLst ?? []) {
    const parts = expr.trim().split(/\s+/);
    const op = parts[0];
    const x = parts.length > 1 ? resolveVal(parts[1]) : 0;
    const y = parts.length > 2 ? resolveVal(parts[2]) : 0;
    const z = parts.length > 3 ? resolveVal(parts[3]) : 0;

    let result: number;
    switch (op) {
      case 'val':
        result = x;
        break;
      case '*/':
        result = z === 0 ? 0 : (x * y) / z;
        break;
      case '+-':
        result = x + y - z;
        break;
      case '+/':
        result = z === 0 ? 0 : (x + y) / z;
        break;
      case '?:':
        result = x > 0 ? y : z;
        break;
      case 'pin':
        result = Math.min(z, Math.max(x, y));
        break;
      case 'min':
        result = Math.min(x, y);
        break;
      case 'max':
        result = Math.max(x, y);
        break;
      case 'abs':
        result = Math.abs(x);
        break;
      case 'sin':
        result = x * Math.sin(((y / OOXML_DEGREE_UNIT) * Math.PI) / 180);
        break;
      case 'cos':
        result = x * Math.cos(((y / OOXML_DEGREE_UNIT) * Math.PI) / 180);
        break;
      case 'tan':
        result = x * Math.tan(((y / OOXML_DEGREE_UNIT) * Math.PI) / 180);
        break;
      case 'at2':
        result = ((Math.atan2(y, x) * 180) / Math.PI) * OOXML_DEGREE_UNIT;
        break;
      case 'cat2':
        result = x * Math.cos(Math.atan2(z, y));
        break;
      case 'sat2':
        result = x * Math.sin(Math.atan2(z, y));
        break;
      case 'sqrt':
        result = Math.sqrt(Math.max(0, x));
        break;
      case 'mod':
        result = Math.hypot(x, y, z);
        break;
      default:
        throw new Error(`Unsupported ECMA-376 guide operator: "${op}"`);
    }
    env.set(name, result);
  }

  const segments: string[] = [];
  let curX = 0;
  let curY = 0;

  for (const cmd of presetDef.pathLst) {
    switch (cmd.op) {
      case 'moveTo': {
        curX = resolveVal(cmd.x);
        curY = resolveVal(cmd.y);
        segments.push(`M ${formatCoord(curX)} ${formatCoord(curY)}`);
        break;
      }
      case 'lnTo': {
        curX = resolveVal(cmd.x);
        curY = resolveVal(cmd.y);
        segments.push(`L ${formatCoord(curX)} ${formatCoord(curY)}`);
        break;
      }
      case 'arcTo': {
        const wR = resolveVal(cmd.wR);
        const hR = resolveVal(cmd.hR);
        const stAngDeg = resolveVal(cmd.stAng) / OOXML_DEGREE_UNIT;
        const swAngDeg = resolveVal(cmd.swAng) / OOXML_DEGREE_UNIT;

        if (wR <= EPS || hR <= EPS || Math.abs(swAngDeg) <= EPS) {
          break;
        }

        const stRayRad = (stAngDeg * Math.PI) / 180;
        const endRayRad = ((stAngDeg + swAngDeg) * Math.PI) / 180;
        const stParam = rayToEllipseParam(stRayRad, wR, hR);
        const endParam = rayToEllipseParam(endRayRad, wR, hR);

        const cx = curX - wR * Math.cos(stParam);
        const cy = curY - hR * Math.sin(stParam);

        const sweepFlag = swAngDeg > 0 ? 1 : 0;
        if (Math.abs(swAngDeg) >= 360 - EPS) {
          const midParam = stParam + (swAngDeg > 0 ? Math.PI : -Math.PI);
          const midX = cx + wR * Math.cos(midParam);
          const midY = cy + hR * Math.sin(midParam);
          segments.push(
            `A ${formatCoord(wR)} ${formatCoord(hR)} 0 1 ${sweepFlag} ${formatCoord(midX)} ${formatCoord(midY)}`,
          );
          segments.push(
            `A ${formatCoord(wR)} ${formatCoord(hR)} 0 1 ${sweepFlag} ${formatCoord(curX)} ${formatCoord(curY)}`,
          );
        } else {
          const endX = cx + wR * Math.cos(endParam);
          const endY = cy + hR * Math.sin(endParam);
          const largeArcFlag = Math.abs(swAngDeg) > 180 ? 1 : 0;
          segments.push(
            `A ${formatCoord(wR)} ${formatCoord(hR)} 0 ${largeArcFlag} ${sweepFlag} ${formatCoord(endX)} ${formatCoord(endY)}`,
          );
          curX = endX;
          curY = endY;
        }
        break;
      }
      case 'quadBezTo': {
        const cx = resolveVal(cmd.cx);
        const cy = resolveVal(cmd.cy);
        curX = resolveVal(cmd.x);
        curY = resolveVal(cmd.y);
        segments.push(
          `Q ${formatCoord(cx)} ${formatCoord(cy)} ${formatCoord(curX)} ${formatCoord(curY)}`,
        );
        break;
      }
      case 'cubicBezTo': {
        const x1 = resolveVal(cmd.x1);
        const y1 = resolveVal(cmd.y1);
        const x2 = resolveVal(cmd.x2);
        const y2 = resolveVal(cmd.y2);
        curX = resolveVal(cmd.x);
        curY = resolveVal(cmd.y);
        segments.push(
          `C ${formatCoord(x1)} ${formatCoord(y1)} ${formatCoord(x2)} ${formatCoord(y2)} ${formatCoord(curX)} ${formatCoord(curY)}`,
        );
        break;
      }
      case 'close': {
        segments.push('Z');
        break;
      }
    }
  }

  return {
    path: segments.join(' '),
    viewBox: [width, height],
  };
}

export const ECMA376_PARAMETRIC_PRESETS = {
  roundRect: {
    avLst: { adj: 16667 },
    gdLst: [
      ['a', 'pin 0 adj 50000'],
      ['x1', '*/ ss a 100000'],
      ['x2', '+- r 0 x1'],
      ['y2', '+- b 0 x1'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'x1' },
      { op: 'arcTo', wR: 'x1', hR: 'x1', stAng: 'cd2', swAng: 'cd4' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'arcTo', wR: 'x1', hR: 'x1', stAng: '3cd4', swAng: 'cd4' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'arcTo', wR: 'x1', hR: 'x1', stAng: 0, swAng: 'cd4' },
      { op: 'lnTo', x: 'x1', y: 'b' },
      { op: 'arcTo', wR: 'x1', hR: 'x1', stAng: 'cd4', swAng: 'cd4' },
      { op: 'close' },
    ],
  },
  round1Rect: {
    avLst: { adj: 16667 },
    gdLst: [
      ['a', 'pin 0 adj 100000'],
      ['x1', '*/ ss a 100000'],
      ['x2', '+- r 0 x1'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 't' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'arcTo', wR: 'x1', hR: 'x1', stAng: '3cd4', swAng: 'cd4' },
      { op: 'lnTo', x: 'r', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
    ],
  },
  round2SameRect: {
    avLst: { adj1: 16667, adj2: 0 },
    gdLst: [
      ['a1', 'pin 0 adj1 50000'],
      ['a2', 'pin 0 adj2 50000'],
      ['x1', '*/ ss a1 100000'],
      ['x2', '+- r 0 x1'],
      ['x3', '*/ ss a2 100000'],
      ['x4', '+- r 0 x3'],
      ['y2', '+- b 0 x3'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'x1' },
      { op: 'arcTo', wR: 'x1', hR: 'x1', stAng: 'cd2', swAng: 'cd4' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'arcTo', wR: 'x1', hR: 'x1', stAng: '3cd4', swAng: 'cd4' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'arcTo', wR: 'x3', hR: 'x3', stAng: 0, swAng: 'cd4' },
      { op: 'lnTo', x: 'x3', y: 'b' },
      { op: 'arcTo', wR: 'x3', hR: 'x3', stAng: 'cd4', swAng: 'cd4' },
      { op: 'close' },
    ],
  },
  round2DiagRect: {
    avLst: { adj1: 16667, adj2: 0 },
    gdLst: [
      ['a1', 'pin 0 adj1 100000'],
      ['a2', 'pin 0 adj2 50000'],
      ['d1', '*/ ss a1 100000'],
      ['d2', '*/ ss a2 100000'],
      ['x2', '+- r 0 d2'],
      ['y1', '+- b 0 d2'],
      ['y2', '+- b 0 d1'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'd1' },
      { op: 'arcTo', wR: 'd1', hR: 'd1', stAng: 'cd2', swAng: 'cd4' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'arcTo', wR: 'd2', hR: 'd2', stAng: '3cd4', swAng: 'cd4' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'arcTo', wR: 'd1', hR: 'd1', stAng: 0, swAng: 'cd4' },
      { op: 'lnTo', x: 'd2', y: 'b' },
      { op: 'arcTo', wR: 'd2', hR: 'd2', stAng: 'cd4', swAng: 'cd4' },
      { op: 'close' },
    ],
  },
  snip1Rect: {
    avLst: { adj: 16667 },
    gdLst: [
      ['a', 'pin 0 adj 100000'],
      ['dx', '*/ ss a 100000'],
      ['x1', '+- r 0 dx'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 't' },
      { op: 'lnTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'r', y: 'dx' },
      { op: 'lnTo', x: 'r', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
    ],
  },
  snip2SameRect: {
    avLst: { adj1: 16667, adj2: 0 },
    gdLst: [
      ['a1', 'pin 0 adj1 50000'],
      ['a2', 'pin 0 adj2 50000'],
      ['d1', '*/ ss a1 100000'],
      ['d2', '*/ ss a2 100000'],
      ['x2', '+- r 0 d1'],
      ['x3', '+- r 0 d2'],
      ['y2', '+- b 0 d2'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'd1' },
      { op: 'lnTo', x: 'd1', y: 't' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'lnTo', x: 'r', y: 'd1' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'lnTo', x: 'x3', y: 'b' },
      { op: 'lnTo', x: 'd2', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'y2' },
      { op: 'close' },
    ],
  },
  snip2DiagRect: {
    avLst: { adj1: 0, adj2: 16667 },
    gdLst: [
      ['a1', 'pin 0 adj1 50000'],
      ['a2', 'pin 0 adj2 100000'],
      ['d1', '*/ ss a1 100000'],
      ['d2', '*/ ss a2 100000'],
      ['x2', '+- r 0 d2'],
      ['y1', '+- b 0 d2'],
      ['x3', '+- r 0 d1'],
      ['y2', '+- b 0 d1'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'd1', y: 't' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'lnTo', x: 'r', y: 'd2' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'lnTo', x: 'x3', y: 'b' },
      { op: 'lnTo', x: 'd2', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'y1' },
      { op: 'lnTo', x: 'l', y: 'd1' },
      { op: 'close' },
    ],
  },
  snipRoundRect: {
    avLst: { adj1: 16667, adj2: 16667 },
    gdLst: [
      ['a1', 'pin 0 adj1 50000'],
      ['a2', 'pin 0 adj2 50000'],
      ['d1', '*/ ss a1 100000'],
      ['d2', '*/ ss a2 100000'],
      ['x2', '+- r 0 d2'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'd1' },
      { op: 'arcTo', wR: 'd1', hR: 'd1', stAng: 'cd2', swAng: 'cd4' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'lnTo', x: 'r', y: 'd2' },
      { op: 'lnTo', x: 'r', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
    ],
  },
  corner: {
    avLst: { adj1: 50000, adj2: 50000 },
    gdLst: [
      ['a1', 'pin 0 adj1 100000'],
      ['a2', 'pin 0 adj2 100000'],
      ['dy', '*/ ss a1 100000'],
      ['dx', '*/ ss a2 100000'],
      ['y1', '+- b 0 dy'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 't' },
      { op: 'lnTo', x: 'dx', y: 't' },
      { op: 'lnTo', x: 'dx', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
    ],
  },
  frame: {
    avLst: { adj1: 12500 },
    gdLst: [
      ['a1', 'pin 0 adj1 50000'],
      ['d', '*/ ss a1 100000'],
      ['x2', '+- r 0 d'],
      ['y2', '+- b 0 d'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 't' },
      { op: 'lnTo', x: 'r', y: 't' },
      { op: 'lnTo', x: 'r', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
      { op: 'moveTo', x: 'd', y: 'd' },
      { op: 'lnTo', x: 'd', y: 'y2' },
      { op: 'lnTo', x: 'x2', y: 'y2' },
      { op: 'lnTo', x: 'x2', y: 'd' },
      { op: 'close' },
    ],
  },
  plus: {
    avLst: { adj: 25000 },
    gdLst: [
      ['a', 'pin 0 adj 50000'],
      ['x1', '*/ ss a 100000'],
      ['x2', '+- r 0 x1'],
      ['y2', '+- b 0 x1'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'x1' },
      { op: 'lnTo', x: 'x1', y: 'x1' },
      { op: 'lnTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'lnTo', x: 'x2', y: 'x1' },
      { op: 'lnTo', x: 'r', y: 'x1' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'lnTo', x: 'x2', y: 'y2' },
      { op: 'lnTo', x: 'x2', y: 'b' },
      { op: 'lnTo', x: 'x1', y: 'b' },
      { op: 'lnTo', x: 'x1', y: 'y2' },
      { op: 'lnTo', x: 'l', y: 'y2' },
      { op: 'close' },
    ],
  },
  triangle: {
    avLst: { adj: 50000 },
    gdLst: [
      ['a', 'pin 0 adj 100000'],
      ['x1', '*/ w a 100000'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'b' },
      { op: 'lnTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'r', y: 'b' },
      { op: 'close' },
    ],
  },
  parallelogram: {
    avLst: { adj: 25000 },
    gdLst: [
      ['maxAdj', '*/ 100000 w ss'],
      ['a', 'pin 0 adj maxAdj'],
      ['x1', '*/ ss a 100000'],
      ['x2', '+- r 0 x1'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'r', y: 't' },
      { op: 'lnTo', x: 'x2', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
    ],
  },
  trapezoid: {
    avLst: { adj: 25000 },
    gdLst: [
      ['maxAdj', '*/ 50000 w ss'],
      ['a', 'pin 0 adj maxAdj'],
      ['x1', '*/ ss a 100000'],
      ['x2', '+- r 0 x1'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'b' },
      { op: 'lnTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'lnTo', x: 'r', y: 'b' },
      { op: 'close' },
    ],
  },
  chevron: {
    avLst: { adj: 50000 },
    gdLst: [
      ['maxAdj', '*/ 100000 w ss'],
      ['a', 'pin 0 adj maxAdj'],
      ['dx', '*/ ss a 100000'],
      ['x1', '+- r 0 dx'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 't' },
      { op: 'lnTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'r', y: 'vc' },
      { op: 'lnTo', x: 'x1', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'lnTo', x: 'dx', y: 'vc' },
      { op: 'close' },
    ],
  },
  donut: {
    avLst: { adj: 25000 },
    gdLst: [
      ['a', 'pin 0 adj 50000'],
      ['dr', '*/ ss a 100000'],
      ['iwd2', '+- wd2 0 dr'],
      ['ihd2', '+- hd2 0 dr'],
      ['x1', '+- hc 0 iwd2'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'vc' },
      { op: 'arcTo', wR: 'wd2', hR: 'hd2', stAng: 'cd2', swAng: 'pos360' },
      { op: 'close' },
      { op: 'moveTo', x: 'x1', y: 'vc' },
      { op: 'arcTo', wR: 'iwd2', hR: 'ihd2', stAng: 'cd2', swAng: 'neg360' },
      { op: 'close' },
    ],
  },
  diagStripe: {
    avLst: { adj: 50000 },
    gdLst: [
      ['a', 'pin 0 adj 100000'],
      ['x1', '*/ w a 100000'],
      ['y1', '*/ h a 100000'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'y1' },
      { op: 'lnTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'r', y: 't' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
    ],
  },
} as const satisfies Record<string, OoxmlPresetDefinition>;

function generateParallelogramRight(w: number, h: number, skewRatio: number): string {
  const dx = w * skewRatio;
  return [
    'M 0 0',
    `L ${formatCoord(w - dx)} 0`,
    `L ${formatCoord(w)} ${formatCoord(h)}`,
    `L ${formatCoord(dx)} ${formatCoord(h)}`,
    'Z',
  ].join(' ');
}

function generateBullet(w: number, h: number, shoulderRatio: number): string {
  const dy = h * shoulderRatio;
  return [
    `M ${formatCoord(w / 2)} 0`,
    `L 0 ${formatCoord(dy)}`,
    `L 0 ${formatCoord(h)}`,
    `L ${formatCoord(w)} ${formatCoord(h)}`,
    `L ${formatCoord(w)} ${formatCoord(dy)}`,
    'Z',
  ].join(' ');
}

function generateMessage(w: number, h: number, tailXRatio: number, tailHRatio: number): string {
  const tx = w * tailXRatio;
  const tw = w * 0.2;
  const bodyBottom = h * (1 - tailHRatio);
  return [
    'M 0 0',
    `L ${formatCoord(w)} 0`,
    `L ${formatCoord(w)} ${formatCoord(bodyBottom)}`,
    `L ${formatCoord(tx + tw)} ${formatCoord(bodyBottom)}`,
    `L ${formatCoord(tx)} ${formatCoord(h)}`,
    `L ${formatCoord(tx)} ${formatCoord(bodyBottom)}`,
    `L 0 ${formatCoord(bodyBottom)}`,
    'Z',
  ].join(' ');
}

function generateRoundMessage(w: number, h: number): string {
  const ss = Math.min(w, h);
  const r = ss * 0.125;
  const tailW = ss * 0.2;
  const tailH = ss * 0.2;
  const bodyBottom = h - tailH;
  const tailRight = w / 2;
  const tailLeft = Math.max(r, tailRight - tailW);
  return [
    `M 0 ${formatCoord(r)}`,
    `A ${formatCoord(r)} ${formatCoord(r)} 0 0 1 ${formatCoord(r)} 0`,
    `L ${formatCoord(w - r)} 0`,
    `A ${formatCoord(r)} ${formatCoord(r)} 0 0 1 ${formatCoord(w)} ${formatCoord(r)}`,
    `L ${formatCoord(w)} ${formatCoord(bodyBottom - r)}`,
    `A ${formatCoord(r)} ${formatCoord(r)} 0 0 1 ${formatCoord(w - r)} ${formatCoord(bodyBottom)}`,
    `L ${formatCoord(tailRight)} ${formatCoord(bodyBottom)}`,
    `L ${formatCoord(tailLeft)} ${formatCoord(h)}`,
    `L ${formatCoord(tailLeft)} ${formatCoord(bodyBottom)}`,
    `L ${formatCoord(r)} ${formatCoord(bodyBottom)}`,
    `A ${formatCoord(r)} ${formatCoord(r)} 0 0 1 0 ${formatCoord(bodyBottom - r)}`,
    'Z',
  ].join(' ');
}

function generatePlus(w: number, h: number, ratio: number): string {
  const k = Math.min(1, Math.max(0.05, ratio));
  if (Math.abs(w - h) <= EPS) {
    return evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.plus, w, h, {
      adj: (1 - k) * 50_000,
    }).path;
  }
  const arm = Math.min(w, h) * k;
  const x1 = (w - arm) / 2;
  const x2 = (w + arm) / 2;
  const y1 = (h - arm) / 2;
  const y2 = (h + arm) / 2;
  return [
    `M ${formatCoord(x1)} 0`,
    `L ${formatCoord(x2)} 0`,
    `L ${formatCoord(x2)} ${formatCoord(y1)}`,
    `L ${formatCoord(w)} ${formatCoord(y1)}`,
    `L ${formatCoord(w)} ${formatCoord(y2)}`,
    `L ${formatCoord(x2)} ${formatCoord(y2)}`,
    `L ${formatCoord(x2)} ${formatCoord(h)}`,
    `L ${formatCoord(x1)} ${formatCoord(h)}`,
    `L ${formatCoord(x1)} ${formatCoord(y2)}`,
    `L 0 ${formatCoord(y2)}`,
    `L 0 ${formatCoord(y1)}`,
    `L ${formatCoord(x1)} ${formatCoord(y1)}`,
    'Z',
  ].join(' ');
}

const minDim = (width: number, height: number) => Math.min(width, height);
const widthDim = (width: number) => width;
const heightDim = (_width: number, height: number) => height;

/**
 * Built-in parametric shape formulas for all 21 frozen `ShapePathFormulasKeys`,
 * backed by ECMA-376 standard preset geometry evaluation and 4 custom formulas.
 */
export const BUILTIN_SHAPE_PATH_FORMULAS: ShapePathFormulaMap = {
  [ShapePathFormulasKeys.ROUND_RECT]: {
    editable: true,
    defaultValue: [0.125],
    range: [[0, 0.5]],
    relative: ['left'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.125]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.roundRect, width, height, {
        adj: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.CUT_RECT_DIAGONAL]: {
    editable: true,
    defaultValue: [0.2],
    range: [[0, 0.95]],
    relative: ['right'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.2]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.snip2DiagRect, width, height, {
        adj1: 0,
        adj2: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.CUT_RECT_SINGLE]: {
    editable: true,
    defaultValue: [0.2],
    range: [[0, 1]],
    relative: ['right'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.2]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.snip1Rect, width, height, {
        adj: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.CUT_RECT_SAMESIDE]: {
    editable: true,
    defaultValue: [0.2],
    range: [[0, 0.5]],
    relative: ['left'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.2]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.snip2SameRect, width, height, {
        adj1: values[0] * 100_000,
        adj2: 0,
      }).path,
  },
  [ShapePathFormulasKeys.ROUND_RECT_DIAGONAL]: {
    editable: true,
    defaultValue: [0.125],
    range: [[0, 1]],
    relative: ['left'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.125]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.round2DiagRect, width, height, {
        adj1: values[0] * 100_000,
        adj2: 0,
      }).path,
  },
  [ShapePathFormulasKeys.ROUND_RECT_SINGLE]: {
    editable: true,
    defaultValue: [0.125],
    range: [[0, 1]],
    relative: ['right'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.125]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.round1Rect, width, height, {
        adj: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.ROUND_RECT_SAMESIDE]: {
    editable: true,
    defaultValue: [0.125],
    range: [[0, 0.5]],
    relative: ['left'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.125]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.round2SameRect, width, height, {
        adj1: values[0] * 100_000,
        adj2: 0,
      }).path,
  },
  [ShapePathFormulasKeys.CUT_ROUND_RECT]: {
    editable: true,
    defaultValue: [0.125],
    range: [[0, 0.5]],
    relative: ['left'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.125]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.snipRoundRect, width, height, {
        adj1: values[0] * 100_000,
        adj2: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.MESSAGE]: {
    editable: true,
    range: [
      [0, 0.8],
      [0.1, 0.3],
    ],
    defaultValue: [0.3, 0.2],
    relative: ['left_bottom', 'bottom'],
    getBaseSize: [widthDim, heightDim],
    formula: (width, height, values = [0.3, 0.2]) =>
      generateMessage(width, height, values[0], values[1]),
  },
  [ShapePathFormulasKeys.ROUND_MESSAGE]: {
    formula: (width, height) => generateRoundMessage(width, height),
  },
  [ShapePathFormulasKeys.L]: {
    editable: true,
    defaultValue: [0.25],
    range: [[0.05, 1]],
    relative: ['left'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.25]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.corner, width, height, {
        adj1: values[0] * 100_000,
        adj2: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.RING_RECT]: {
    editable: true,
    defaultValue: [0.25],
    range: [[0.05, 0.5]],
    relative: ['left'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.25]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.frame, width, height, {
        adj1: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.DONUT]: {
    editable: true,
    defaultValue: [0.25],
    range: [[0.05, 0.5]],
    relative: ['left'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.25]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.donut, width, height, {
        adj: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.DIAGSTRIPE]: {
    editable: true,
    defaultValue: [0.5],
    range: [[0, 0.95]],
    relative: ['left'],
    getBaseSize: [widthDim],
    formula: (width, height, values = [0.5]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.diagStripe, width, height, {
        adj: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.PLUS]: {
    editable: true,
    defaultValue: [0.6],
    range: [[0.05, 1]],
    relative: ['center'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.6]) => generatePlus(width, height, values[0]),
  },
  [ShapePathFormulasKeys.TRIANGLE]: {
    editable: true,
    defaultValue: [0.5],
    range: [[0, 1]],
    relative: ['left'],
    getBaseSize: [widthDim],
    formula: (width, height, values = [0.5]) =>
      evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.triangle, width, height, {
        adj: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.PARALLELOGRAM_LEFT]: {
    editable: true,
    defaultValue: [0.25],
    range: [[0, 0.95]],
    relative: ['left'],
    getBaseSize: [widthDim],
    formula: (width, height, values = [0.25]) => {
      const ss = Math.min(width, height);
      return evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.parallelogram, width, height, {
        adj: values[0] * (width / ss) * 100_000,
      }).path;
    },
  },
  [ShapePathFormulasKeys.PARALLELOGRAM_RIGHT]: {
    editable: true,
    defaultValue: [0.25],
    range: [[0, 0.95]],
    relative: ['right'],
    getBaseSize: [widthDim],
    formula: (width, height, values = [0.25]) =>
      generateParallelogramRight(width, height, values[0]),
  },
  [ShapePathFormulasKeys.TRAPEZOID]: {
    editable: true,
    defaultValue: [0.25],
    range: [[0, 0.5]],
    relative: ['left'],
    getBaseSize: [widthDim],
    formula: (width, height, values = [0.25]) => {
      const ss = Math.min(width, height);
      return evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.trapezoid, width, height, {
        adj: values[0] * (width / ss) * 100_000,
      }).path;
    },
  },
  [ShapePathFormulasKeys.BULLET]: {
    editable: true,
    defaultValue: [0.2],
    range: [[0, 1]],
    relative: ['top'],
    getBaseSize: [heightDim],
    formula: (width, height, values = [0.2]) => generateBullet(width, height, values[0]),
  },
  [ShapePathFormulasKeys.INDICATOR]: {
    editable: true,
    defaultValue: [0.2],
    range: [[0, 0.95]],
    relative: ['right'],
    getBaseSize: [widthDim],
    formula: (width, height, values = [0.2]) => {
      const ss = Math.min(width, height);
      return evaluateOoxmlPreset(ECMA376_PARAMETRIC_PRESETS.chevron, width, height, {
        adj: values[0] * (width / ss) * 100_000,
      }).path;
    },
  },
};

export function isValidGeneratedShapePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.trim().length > 0 &&
    !/\b(?:NaN|Infinity|undefined)\b/.test(path)
  );
}

/**
 * Strict eligibility predicate enforcing zero-deformation compatibility for
 * persisted shapes: formula recomputation is permitted only when dimensions
 * are finite positive numbers and—for editable formulas—every declared
 * keypoint is present (exact arity), finite, and within its legal domain.
 */
export function canRecomputeShapeFormula(
  element: Pick<PPTShapeElement, 'pathFormula' | 'keypoints' | 'width' | 'height'>,
  formula: ShapePathFormula | undefined,
  targetWidth = element.width,
  targetHeight = element.height,
): boolean {
  if (!element.pathFormula || !formula) return false;
  if (
    !Number.isFinite(targetWidth) ||
    !Number.isFinite(targetHeight) ||
    targetWidth <= 0 ||
    targetHeight <= 0
  ) {
    return false;
  }

  if (!formula.editable) return true;

  const ranges = formula.range;
  const keypoints = element.keypoints;
  if (!Array.isArray(ranges) || ranges.length === 0) return false;
  if (!Array.isArray(keypoints) || keypoints.length !== ranges.length) return false;

  for (let i = 0; i < ranges.length; i += 1) {
    const value = keypoints[i];
    const [min, max] = ranges[i];
    if (!Number.isFinite(value) || value < min - EPS || value > max + EPS) {
      return false;
    }
  }

  return true;
}

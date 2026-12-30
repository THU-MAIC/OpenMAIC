import { ShapePathFormulasKeys, type PPTShapeElement } from '@openmaic/dsl';

const EPS = 1e-6;
const OOXML_DEGREE_UNIT = 60_000;
const FULL_CIRCLE_OOXML = 360 * OOXML_DEGREE_UNIT;

/** Format a numeric SVG path coordinate cleanly without trailing noise or -0. */
export function formatCoord(n: number): string {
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

export interface ShapePathFormula {
  editable?: boolean;
  defaultValue?: number[];
  range?: [number, number][];
  relative?: string[];
  getBaseSize?: ((width: number, height: number) => number)[];
  formula: (width: number, height: number, values?: number[]) => string;
}

/**
 * Evaluate a declarative ECMA-376 Part 1 (ISO/IEC 29500-1 §20.1.9) DrawingML
 * preset shape definition into an SVG path string in coordinate space [0, w] x [0, h].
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

  // Built-in ECMA-376 §20.1.9.11 geometry guide variables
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
    ['wd5', width / 5],
    ['hd5', height / 5],
    ['wd6', width / 6],
    ['hd6', height / 6],
    ['wd8', width / 8],
    ['hd8', height / 8],
    ['wd10', width / 10],
    ['hd10', height / 10],
    ['hc', width / 2],
    ['vc', height / 2],
    ['ss', ss],
    ['ls', ls],
    ['ssd2', ss / 2],
    ['ssd4', ss / 4],
    ['ssd6', ss / 6],
    ['ssd8', ss / 8],
    ['ssd16', ss / 16],
    ['cd2', 180 * OOXML_DEGREE_UNIT],
    ['cd4', 90 * OOXML_DEGREE_UNIT],
    ['3cd4', 270 * OOXML_DEGREE_UNIT],
    ['cd8', 45 * OOXML_DEGREE_UNIT],
    ['3cd8', 135 * OOXML_DEGREE_UNIT],
    ['5cd8', 225 * OOXML_DEGREE_UNIT],
    ['7cd8', 315 * OOXML_DEGREE_UNIT],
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

// ============================================================================
// ECMA-376 Standard Preset Definitions (ISO/IEC 29500-1 presetShapeDefinitions)
// ============================================================================

export const ECMA376_PRESETS = {
  rect: {
    pathLst: [
      { op: 'moveTo', x: 'l', y: 't' },
      { op: 'lnTo', x: 'r', y: 't' },
      { op: 'lnTo', x: 'r', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
    ],
  },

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
      // Outer rectangle clockwise
      { op: 'moveTo', x: 'l', y: 't' },
      { op: 'lnTo', x: 'r', y: 't' },
      { op: 'lnTo', x: 'r', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
      // Inner cutout counter-clockwise for nonzero and evenodd fill compatibility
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
      // Outer ellipse clockwise starting at leftmost point
      { op: 'moveTo', x: 'l', y: 'vc' },
      { op: 'arcTo', wR: 'wd2', hR: 'hd2', stAng: 'cd2', swAng: 'pos360' },
      { op: 'close' },
      // Inner ellipse counter-clockwise starting at leftmost inner point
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

  ellipse: {
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'vc' },
      { op: 'arcTo', wR: 'wd2', hR: 'hd2', stAng: 'cd2', swAng: 'pos360' },
      { op: 'close' },
    ],
  },

  rtTriangle: {
    pathLst: [
      { op: 'moveTo', x: 'l', y: 't' },
      { op: 'lnTo', x: 'r', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
    ],
  },

  diamond: {
    pathLst: [
      { op: 'moveTo', x: 'hc', y: 't' },
      { op: 'lnTo', x: 'r', y: 'vc' },
      { op: 'lnTo', x: 'hc', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'vc' },
      { op: 'close' },
    ],
  },

  pie: {
    avLst: { adj1: 0, adj2: 16200000 },
    gdLst: [
      ['stAng', 'val adj1'],
      ['enAng', 'val adj2'],
      ['sw', '+- enAng 0 stAng'],
      ['swPos', '?: sw sw 21600000'],
      ['swAng', '?: sw sw 21600000'],
      ['sx', 'cos wd2 stAng'],
      ['sy', 'sin hd2 stAng'],
      ['x1', '+- hc sx 0'],
      ['y1', '+- vc sy 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'hc', y: 'vc' },
      { op: 'lnTo', x: 'x1', y: 'y1' },
      { op: 'arcTo', wR: 'wd2', hR: 'hd2', stAng: 'stAng', swAng: 'swAng' },
      { op: 'close' },
    ],
  },

  chord: {
    avLst: { adj1: 2700000, adj2: 16200000 },
    gdLst: [
      ['stAng', 'val adj1'],
      ['enAng', 'val adj2'],
      ['swAng', '+- enAng 0 stAng'],
      ['sx', 'cos wd2 stAng'],
      ['sy', 'sin hd2 stAng'],
      ['x1', '+- hc sx 0'],
      ['y1', '+- vc sy 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'x1', y: 'y1' },
      { op: 'arcTo', wR: 'wd2', hR: 'hd2', stAng: 'stAng', swAng: 'swAng' },
      { op: 'close' },
    ],
  },

  homePlate: {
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
      { op: 'close' },
    ],
  },

  rightArrow: {
    avLst: { adj1: 50000, adj2: 50000 },
    gdLst: [
      ['a1', 'pin 0 adj1 100000'],
      ['maxAdj2', '*/ 100000 w ss'],
      ['a2', 'pin 0 adj2 maxAdj2'],
      ['dx1', '*/ ss a2 100000'],
      ['x1', '+- r 0 dx1'],
      ['dy1', '*/ h a1 200000'],
      ['y1', '+- vc 0 dy1'],
      ['y2', '+- vc dy1 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'y1' },
      { op: 'lnTo', x: 'x1', y: 'y1' },
      { op: 'lnTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'r', y: 'vc' },
      { op: 'lnTo', x: 'x1', y: 'b' },
      { op: 'lnTo', x: 'x1', y: 'y2' },
      { op: 'lnTo', x: 'l', y: 'y2' },
      { op: 'close' },
    ],
  },

  leftArrow: {
    avLst: { adj1: 50000, adj2: 50000 },
    gdLst: [
      ['a1', 'pin 0 adj1 100000'],
      ['maxAdj2', '*/ 100000 w ss'],
      ['a2', 'pin 0 adj2 maxAdj2'],
      ['x1', '*/ ss a2 100000'],
      ['dy1', '*/ h a1 200000'],
      ['y1', '+- vc 0 dy1'],
      ['y2', '+- vc dy1 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'vc' },
      { op: 'lnTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'x1', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'lnTo', x: 'x1', y: 'y2' },
      { op: 'lnTo', x: 'x1', y: 'b' },
      { op: 'close' },
    ],
  },

  upArrow: {
    avLst: { adj1: 50000, adj2: 50000 },
    gdLst: [
      ['a1', 'pin 0 adj1 100000'],
      ['maxAdj2', '*/ 100000 h ss'],
      ['a2', 'pin 0 adj2 maxAdj2'],
      ['y1', '*/ ss a2 100000'],
      ['dx1', '*/ w a1 200000'],
      ['x1', '+- hc 0 dx1'],
      ['x2', '+- hc dx1 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'hc', y: 't' },
      { op: 'lnTo', x: 'r', y: 'y1' },
      { op: 'lnTo', x: 'x2', y: 'y1' },
      { op: 'lnTo', x: 'x2', y: 'b' },
      { op: 'lnTo', x: 'x1', y: 'b' },
      { op: 'lnTo', x: 'x1', y: 'y1' },
      { op: 'lnTo', x: 'l', y: 'y1' },
      { op: 'close' },
    ],
  },

  downArrow: {
    avLst: { adj1: 50000, adj2: 50000 },
    gdLst: [
      ['a1', 'pin 0 adj1 100000'],
      ['maxAdj2', '*/ 100000 h ss'],
      ['a2', 'pin 0 adj2 maxAdj2'],
      ['dy1', '*/ ss a2 100000'],
      ['y1', '+- b 0 dy1'],
      ['dx1', '*/ w a1 200000'],
      ['x1', '+- hc 0 dx1'],
      ['x2', '+- hc dx1 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'lnTo', x: 'x2', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y1' },
      { op: 'lnTo', x: 'hc', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'y1' },
      { op: 'lnTo', x: 'x1', y: 'y1' },
      { op: 'close' },
    ],
  },

  leftRightArrow: {
    avLst: { adj1: 40000, adj2: 30000 },
    gdLst: [
      ['a1', 'pin 0 adj1 100000'],
      ['maxAdj2', '*/ 50000 w ss'],
      ['a2', 'pin 0 adj2 maxAdj2'],
      ['x1', '*/ ss a2 100000'],
      ['x2', '+- r 0 x1'],
      ['dy1', '*/ h a1 200000'],
      ['y1', '+- vc 0 dy1'],
      ['y2', '+- vc dy1 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'vc' },
      { op: 'lnTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'x1', y: 'y1' },
      { op: 'lnTo', x: 'x2', y: 'y1' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'lnTo', x: 'r', y: 'vc' },
      { op: 'lnTo', x: 'x2', y: 'b' },
      { op: 'lnTo', x: 'x2', y: 'y2' },
      { op: 'lnTo', x: 'x1', y: 'y2' },
      { op: 'lnTo', x: 'x1', y: 'b' },
      { op: 'close' },
    ],
  },

  upDownArrow: {
    avLst: { adj1: 40000, adj2: 30000 },
    gdLst: [
      ['a1', 'pin 0 adj1 100000'],
      ['maxAdj2', '*/ 50000 h ss'],
      ['a2', 'pin 0 adj2 maxAdj2'],
      ['y1', '*/ ss a2 100000'],
      ['y2', '+- b 0 y1'],
      ['dx1', '*/ w a1 200000'],
      ['x1', '+- hc 0 dx1'],
      ['x2', '+- hc dx1 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'hc', y: 't' },
      { op: 'lnTo', x: 'r', y: 'y1' },
      { op: 'lnTo', x: 'x2', y: 'y1' },
      { op: 'lnTo', x: 'x2', y: 'y2' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'lnTo', x: 'hc', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'y2' },
      { op: 'lnTo', x: 'x1', y: 'y2' },
      { op: 'lnTo', x: 'x1', y: 'y1' },
      { op: 'lnTo', x: 'l', y: 'y1' },
      { op: 'close' },
    ],
  },

  quadArrow: {
    avLst: { adj1: 20000, adj2: 20000, adj3: 20000 },
    gdLst: [
      ['a1', 'pin 0 adj1 50000'],
      ['a2', 'pin 0 adj2 50000'],
      ['a3', 'pin 0 adj3 50000'],
      ['x1', '*/ ss a3 100000'],
      ['x4', '+- r 0 x1'],
      ['dx2', '*/ ss a2 100000'],
      ['x2', '+- hc 0 dx2'],
      ['x3', '+- hc dx2 0'],
      ['dx1', '*/ ss a1 200000'],
      ['xl', '+- hc 0 dx1'],
      ['xr', '+- hc dx1 0'],
      ['y1', '*/ ss a3 100000'],
      ['y4', '+- b 0 y1'],
      ['y2', '+- vc 0 dx2'],
      ['y3', '+- vc dx2 0'],
      ['yt', '+- vc 0 dx1'],
      ['yb', '+- vc dx1 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'hc', y: 't' },
      { op: 'lnTo', x: 'x3', y: 'y1' },
      { op: 'lnTo', x: 'xr', y: 'y1' },
      { op: 'lnTo', x: 'xr', y: 'yt' },
      { op: 'lnTo', x: 'x4', y: 'yt' },
      { op: 'lnTo', x: 'x4', y: 'y2' },
      { op: 'lnTo', x: 'r', y: 'vc' },
      { op: 'lnTo', x: 'x4', y: 'y3' },
      { op: 'lnTo', x: 'x4', y: 'yb' },
      { op: 'lnTo', x: 'xr', y: 'yb' },
      { op: 'lnTo', x: 'xr', y: 'y4' },
      { op: 'lnTo', x: 'x3', y: 'y4' },
      { op: 'lnTo', x: 'hc', y: 'b' },
      { op: 'lnTo', x: 'x2', y: 'y4' },
      { op: 'lnTo', x: 'xl', y: 'y4' },
      { op: 'lnTo', x: 'xl', y: 'yb' },
      { op: 'lnTo', x: 'x1', y: 'yb' },
      { op: 'lnTo', x: 'x1', y: 'y3' },
      { op: 'lnTo', x: 'l', y: 'vc' },
      { op: 'lnTo', x: 'x1', y: 'y2' },
      { op: 'lnTo', x: 'x1', y: 'yt' },
      { op: 'lnTo', x: 'xl', y: 'yt' },
      { op: 'lnTo', x: 'xl', y: 'y1' },
      { op: 'lnTo', x: 'x2', y: 'y1' },
      { op: 'close' },
    ],
  },

  notchedRightArrow: {
    avLst: { adj1: 50000, adj2: 50000 },
    gdLst: [
      ['a1', 'pin 0 adj1 100000'],
      ['maxAdj2', '*/ 100000 w ss'],
      ['a2', 'pin 0 adj2 maxAdj2'],
      ['dx1', '*/ ss a2 100000'],
      ['x1', '+- r 0 dx1'],
      ['dx2', '*/ dx1 1 2'],
      ['dy1', '*/ h a1 200000'],
      ['y1', '+- vc 0 dy1'],
      ['y2', '+- vc dy1 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'y1' },
      { op: 'lnTo', x: 'x1', y: 'y1' },
      { op: 'lnTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'r', y: 'vc' },
      { op: 'lnTo', x: 'x1', y: 'b' },
      { op: 'lnTo', x: 'x1', y: 'y2' },
      { op: 'lnTo', x: 'l', y: 'y2' },
      { op: 'lnTo', x: 'dx2', y: 'vc' },
      { op: 'close' },
    ],
  },

  rightArrowCallout: {
    avLst: { adj1: 20000, adj2: 40000, adj3: 40000, adj4: 40000 },
    gdLst: [
      ['xBody', '*/ w adj4 100000'],
      ['xHead', '+- r 0 80'],
      ['xNeck', '*/ w 60000 100000'],
      ['yShaftTop', '*/ h 40000 100000'],
      ['yShaftBot', '*/ h 60000 100000'],
      ['yHeadTop', '*/ h 10000 100000'],
      ['yHeadBot', '*/ h 90000 100000'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 't' },
      { op: 'lnTo', x: 'xBody', y: 't' },
      { op: 'lnTo', x: 'xBody', y: 'yShaftTop' },
      { op: 'lnTo', x: 'xNeck', y: 'yShaftTop' },
      { op: 'lnTo', x: 'xNeck', y: 'yHeadTop' },
      { op: 'lnTo', x: 'r', y: 'vc' },
      { op: 'lnTo', x: 'xNeck', y: 'yHeadBot' },
      { op: 'lnTo', x: 'xNeck', y: 'yShaftBot' },
      { op: 'lnTo', x: 'xBody', y: 'yShaftBot' },
      { op: 'lnTo', x: 'xBody', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
    ],
  },

  mathPlus: {
    avLst: { adj1: 30000 },
    gdLst: [
      ['a1', 'pin 0 adj1 100000'],
      ['arm', '*/ ss a1 200000'],
      ['x1', '+- hc 0 arm'],
      ['x2', '+- hc arm 0'],
      ['y1', '+- vc 0 arm'],
      ['y2', '+- vc arm 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'lnTo', x: 'x2', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'lnTo', x: 'x2', y: 'y2' },
      { op: 'lnTo', x: 'x2', y: 'b' },
      { op: 'lnTo', x: 'x1', y: 'b' },
      { op: 'lnTo', x: 'x1', y: 'y2' },
      { op: 'lnTo', x: 'l', y: 'y2' },
      { op: 'lnTo', x: 'l', y: 'y1' },
      { op: 'lnTo', x: 'x1', y: 'y1' },
      { op: 'close' },
    ],
  },

  mathMinus: {
    avLst: { adj1: 30000 },
    gdLst: [
      ['a1', 'pin 0 adj1 100000'],
      ['dy', '*/ h a1 200000'],
      ['y1', '+- vc 0 dy'],
      ['y2', '+- vc dy 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'lnTo', x: 'l', y: 'y2' },
      { op: 'close' },
    ],
  },

  mathMultiply: {
    avLst: { adj1: 20000 },
    gdLst: [
      ['a1', 'pin 0 adj1 45000'],
      ['d', '*/ ss a1 100000'],
      ['x2', '+- r 0 d'],
      ['y2', '+- b 0 d'],
      ['ix1', '+- hc 0 d'],
      ['ix2', '+- hc d 0'],
      ['iy1', '+- vc 0 d'],
      ['iy2', '+- vc d 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'd', y: 't' },
      { op: 'lnTo', x: 'hc', y: 'iy1' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'lnTo', x: 'r', y: 'd' },
      { op: 'lnTo', x: 'ix2', y: 'vc' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'lnTo', x: 'x2', y: 'b' },
      { op: 'lnTo', x: 'hc', y: 'iy2' },
      { op: 'lnTo', x: 'd', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'y2' },
      { op: 'lnTo', x: 'ix1', y: 'vc' },
      { op: 'lnTo', x: 'l', y: 'd' },
      { op: 'close' },
    ],
  },

  mathDivide: {
    avLst: { adj1: 20000, adj2: 12500 },
    gdLst: [
      ['dy', '*/ h adj1 200000'],
      ['y1', '+- vc 0 dy'],
      ['y2', '+- vc dy 0'],
      ['rad', '*/ ss adj2 100000'],
      ['topCy', 'val rad'],
      ['botCy', '+- b 0 rad'],
      ['dotLeft', '+- hc 0 rad'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'lnTo', x: 'l', y: 'y2' },
      { op: 'close' },
      { op: 'moveTo', x: 'dotLeft', y: 'topCy' },
      { op: 'arcTo', wR: 'rad', hR: 'rad', stAng: 'cd2', swAng: 'pos360' },
      { op: 'close' },
      { op: 'moveTo', x: 'dotLeft', y: 'botCy' },
      { op: 'arcTo', wR: 'rad', hR: 'rad', stAng: 'cd2', swAng: 'pos360' },
      { op: 'close' },
    ],
  },

  mathEqual: {
    avLst: { adj1: 25000, adj2: 20000 },
    gdLst: [
      ['barH', '*/ h adj1 100000'],
      ['gap', '*/ h adj2 200000'],
      ['y2', '+- vc 0 gap'],
      ['y1', '+- y2 0 barH'],
      ['y3', '+- vc gap 0'],
      ['y4', '+- y3 barH 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'lnTo', x: 'l', y: 'y2' },
      { op: 'close' },
      { op: 'moveTo', x: 'l', y: 'y3' },
      { op: 'lnTo', x: 'r', y: 'y3' },
      { op: 'lnTo', x: 'r', y: 'y4' },
      { op: 'lnTo', x: 'l', y: 'y4' },
      { op: 'close' },
    ],
  },

  mathNotEqual: {
    gdLst: [
      ['x1', '*/ w 60000 100000'],
      ['x2', '*/ w 85000 100000'],
      ['x3', '*/ w 75000 100000'],
      ['x4', '*/ w 65000 100000'],
      ['x5', '*/ w 55000 100000'],
      ['x6', '*/ w 45000 100000'],
      ['x7', '*/ w 35000 100000'],
      ['x8', '*/ w 10000 100000'],
      ['x9', '*/ w 20000 100000'],
      ['x10', '*/ w 30000 100000'],
      ['x11', '*/ w 40000 100000'],
      ['x12', '*/ w 50000 100000'],
      ['y1', '*/ h 20000 100000'],
      ['y2', '*/ h 40000 100000'],
      ['y3', '*/ h 60000 100000'],
      ['y4', '*/ h 80000 100000'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'lnTo', x: 'x3', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'lnTo', x: 'x4', y: 'y2' },
      { op: 'lnTo', x: 'x5', y: 'y3' },
      { op: 'lnTo', x: 'r', y: 'y3' },
      { op: 'lnTo', x: 'r', y: 'y4' },
      { op: 'lnTo', x: 'x6', y: 'y4' },
      { op: 'lnTo', x: 'x7', y: 'b' },
      { op: 'lnTo', x: 'x8', y: 'b' },
      { op: 'lnTo', x: 'x9', y: 'y4' },
      { op: 'lnTo', x: 'l', y: 'y4' },
      { op: 'lnTo', x: 'l', y: 'y3' },
      { op: 'lnTo', x: 'x10', y: 'y3' },
      { op: 'lnTo', x: 'x11', y: 'y2' },
      { op: 'lnTo', x: 'l', y: 'y2' },
      { op: 'lnTo', x: 'l', y: 'y1' },
      { op: 'lnTo', x: 'x12', y: 'y1' },
      { op: 'close' },
    ],
  },

  flowChartDelay: {
    gdLst: [
      ['rx', '*/ w 25000 100000'],
      ['x1', '+- r 0 rx'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 't' },
      { op: 'lnTo', x: 'x1', y: 't' },
      { op: 'arcTo', wR: 'rx', hR: 'hd2', stAng: '3cd4', swAng: 'cd2' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
    ],
  },

  flowChartTerminator: {
    gdLst: [
      ['rx', '*/ w 25000 100000'],
      ['x2', '+- r 0 rx'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'rx', y: 't' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'arcTo', wR: 'rx', hR: 'hd2', stAng: '3cd4', swAng: 'cd2' },
      { op: 'lnTo', x: 'rx', y: 'b' },
      { op: 'arcTo', wR: 'rx', hR: 'hd2', stAng: 'cd4', swAng: 'cd2' },
      { op: 'close' },
    ],
  },

  flowChartManualInput: {
    gdLst: [['y1', '*/ h 25000 100000']],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'y1' },
      { op: 'lnTo', x: 'r', y: 't' },
      { op: 'lnTo', x: 'r', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
    ],
  },

  flowChartDocument: {
    gdLst: [
      ['y1', '*/ h 82000 100000'],
      ['cx1', '*/ w 60000 100000'],
      ['cy1', '*/ h 68000 100000'],
      ['cx2', '*/ w 40000 100000'],
      ['cy2', '*/ h 108000 100000'],
      ['y2', '*/ h 90000 100000'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 't' },
      { op: 'lnTo', x: 'r', y: 't' },
      { op: 'lnTo', x: 'r', y: 'y1' },
      { op: 'cubicBezTo', x1: 'cx1', y1: 'cy1', x2: 'cx2', y2: 'cy2', x: 'l', y: 'y2' },
      { op: 'close' },
    ],
  },

  flowChartMagneticDrum: {
    gdLst: [
      ['rx', '*/ w 20000 100000'],
      ['x2', '+- r 0 rx'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'x2', y: 't' },
      { op: 'arcTo', wR: 'rx', hR: 'hd2', stAng: '3cd4', swAng: 'cd2' },
      { op: 'lnTo', x: 'rx', y: 'b' },
      { op: 'arcTo', wR: 'rx', hR: 'hd2', stAng: 'cd4', swAng: 'cd2' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'close' },
      { op: 'moveTo', x: 'x2', y: 'b' },
      { op: 'arcTo', wR: 'rx', hR: 'hd2', stAng: 'cd4', swAng: 'cd2' },
    ],
  },

  can: {
    gdLst: [
      ['ry', '*/ h 20000 100000'],
      ['y2', '+- b 0 ry'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'ry' },
      { op: 'arcTo', wR: 'wd2', hR: 'ry', stAng: 'cd2', swAng: 'cd2' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'arcTo', wR: 'wd2', hR: 'ry', stAng: 0, swAng: 'cd2' },
      { op: 'lnTo', x: 'l', y: 'ry' },
      { op: 'close' },
      { op: 'moveTo', x: 'r', y: 'ry' },
      { op: 'arcTo', wR: 'wd2', hR: 'ry', stAng: 0, swAng: 'cd2' },
    ],
  },

  cube: {
    avLst: { adj: 25000 },
    gdLst: [
      ['d', '*/ ss adj 100000'],
      ['x2', '+- r 0 d'],
      ['y2', '+- b 0 d'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'd' },
      { op: 'lnTo', x: 'd', y: 't' },
      { op: 'lnTo', x: 'r', y: 't' },
      { op: 'lnTo', x: 'r', y: 'y2' },
      { op: 'lnTo', x: 'x2', y: 'b' },
      { op: 'lnTo', x: 'l', y: 'b' },
      { op: 'close' },
      { op: 'moveTo', x: 'l', y: 'd' },
      { op: 'lnTo', x: 'x2', y: 'd' },
      { op: 'lnTo', x: 'r', y: 't' },
      { op: 'moveTo', x: 'x2', y: 'd' },
      { op: 'lnTo', x: 'x2', y: 'b' },
    ],
  },

  lightningBolt: {
    gdLst: [
      ['x1', '*/ w 39000 100000'],
      ['x2', '*/ w 62000 100000'],
      ['x3', '*/ w 51000 100000'],
      ['x4', '*/ w 80000 100000'],
      ['x5', '*/ w 66000 100000'],
      ['x6', '*/ w 100000 100000'],
      ['x7', '*/ w 48000 100000'],
      ['x8', '*/ w 36000 100000'],
      ['x9', '*/ w 24000 100000'],
      ['x10', '*/ w 33000 100000'],
      ['y1', '*/ h 22000 100000'],
      ['y2', '*/ h 42000 100000'],
      ['y3', '*/ h 50000 100000'],
      ['y4', '*/ h 68000 100000'],
      ['y5', '*/ h 74000 100000'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'x1', y: 't' },
      { op: 'lnTo', x: 'x2', y: 't' },
      { op: 'lnTo', x: 'x3', y: 'y1' },
      { op: 'lnTo', x: 'x4', y: 'y2' },
      { op: 'lnTo', x: 'x5', y: 'y3' },
      { op: 'lnTo', x: 'x6', y: 'b' },
      { op: 'lnTo', x: 'x7', y: 'y4' },
      { op: 'lnTo', x: 'x8', y: 'y5' },
      { op: 'lnTo', x: 'x9', y: 'y2' },
      { op: 'lnTo', x: 'x10', y: 'y1' },
      { op: 'close' },
    ],
  },

  moon: {
    avLst: { adj: 50000 },
    gdLst: [
      ['a', 'pin 0 adj 87500'],
      ['x1', '*/ w a 100000'],
      ['rxIn', '+- w 0 x1'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'r', y: 't' },
      { op: 'arcTo', wR: 'w', hR: 'hd2', stAng: '3cd4', swAng: '-10800000' },
      { op: 'arcTo', wR: 'rxIn', hR: 'hd2', stAng: 'cd4', swAng: 'cd2' },
      { op: 'close' },
    ],
  },

  noSmoking: {
    avLst: { adj: 16000 },
    gdLst: [
      ['d', '*/ ss adj 100000'],
      ['iwd2', '+- wd2 0 d'],
      ['ihd2', '+- hd2 0 d'],
      ['x1', '+- hc 0 iwd2'],
      ['barW', '*/ d 70000 100000'],
      ['s', '*/ iwd2 70710 100000'],
      ['lx', '+- hc 0 s'],
      ['rx', '+- hc s 0'],
      ['ty', '+- vc 0 s'],
      ['by', '+- vc s 0'],
    ],
    pathLst: [
      { op: 'moveTo', x: 'l', y: 'vc' },
      { op: 'arcTo', wR: 'wd2', hR: 'hd2', stAng: 'cd2', swAng: 'pos360' },
      { op: 'close' },
      { op: 'moveTo', x: 'x1', y: 'vc' },
      { op: 'arcTo', wR: 'iwd2', hR: 'ihd2', stAng: 'cd2', swAng: 'neg360' },
      { op: 'close' },
      { op: 'moveTo', x: 'lx', y: 'ty' },
      { op: 'lnTo', x: 'rx', y: 'by' },
    ],
  },
} as const satisfies Record<string, OoxmlPresetDefinition>;

export type Ecma376PresetName = keyof typeof ECMA376_PRESETS;

// ============================================================================
// Proprietary Parametric Formulas (No Direct ECMA-376 Equivalent)
// ============================================================================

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
    return evaluateOoxmlPreset(ECMA376_PRESETS.plus, w, h, { adj: (1 - k) * 50_000 }).path;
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
 * All 21 frozen parametric shape formulas keyed by `ShapePathFormulasKeys`.
 *
 * 17 keys delegate directly to the ECMA-376 DrawingML preset evaluator
 * (with exact axis/guide conversions where DrawingML differs from editor ratio
 * space); 4 keys (`parallelogramRight`, `bullet`, `message`, `roundMessage`)
 * implement independent parametric geometric formulas.
 */
export const SHAPE_PATH_FORMULAS: Record<ShapePathFormulasKeys, ShapePathFormula> = {
  [ShapePathFormulasKeys.ROUND_RECT]: {
    editable: true,
    defaultValue: [0.125],
    range: [[0, 0.5]],
    relative: ['left'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.125]) =>
      evaluateOoxmlPreset(ECMA376_PRESETS.roundRect, width, height, {
        adj: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.ROUND_RECT_SINGLE]: {
    editable: true,
    defaultValue: [0.125],
    range: [[0, 1]],
    relative: ['right'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.125]) =>
      evaluateOoxmlPreset(ECMA376_PRESETS.round1Rect, width, height, {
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
      evaluateOoxmlPreset(ECMA376_PRESETS.round2SameRect, width, height, {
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
      evaluateOoxmlPreset(ECMA376_PRESETS.round2DiagRect, width, height, {
        adj1: values[0] * 100_000,
        adj2: 0,
      }).path,
  },
  [ShapePathFormulasKeys.CUT_RECT_SINGLE]: {
    editable: true,
    defaultValue: [0.2],
    range: [[0, 1]],
    relative: ['right'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.2]) =>
      evaluateOoxmlPreset(ECMA376_PRESETS.snip1Rect, width, height, {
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
      evaluateOoxmlPreset(ECMA376_PRESETS.snip2SameRect, width, height, {
        adj1: values[0] * 100_000,
        adj2: 0,
      }).path,
  },
  [ShapePathFormulasKeys.CUT_RECT_DIAGONAL]: {
    editable: true,
    defaultValue: [0.2],
    range: [[0, 0.95]],
    relative: ['right'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.2]) =>
      evaluateOoxmlPreset(ECMA376_PRESETS.snip2DiagRect, width, height, {
        adj1: 0,
        adj2: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.CUT_ROUND_RECT]: {
    editable: true,
    defaultValue: [0.125],
    range: [[0, 0.5]],
    relative: ['left'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.125]) =>
      evaluateOoxmlPreset(ECMA376_PRESETS.snipRoundRect, width, height, {
        adj1: values[0] * 100_000,
        adj2: values[0] * 100_000,
      }).path,
  },
  [ShapePathFormulasKeys.L]: {
    editable: true,
    defaultValue: [0.25],
    range: [[0.05, 1]],
    relative: ['left'],
    getBaseSize: [minDim],
    formula: (width, height, values = [0.25]) =>
      evaluateOoxmlPreset(ECMA376_PRESETS.corner, width, height, {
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
      evaluateOoxmlPreset(ECMA376_PRESETS.frame, width, height, {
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
      evaluateOoxmlPreset(ECMA376_PRESETS.donut, width, height, {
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
      evaluateOoxmlPreset(ECMA376_PRESETS.diagStripe, width, height, {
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
      evaluateOoxmlPreset(ECMA376_PRESETS.triangle, width, height, {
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
      return evaluateOoxmlPreset(ECMA376_PRESETS.parallelogram, width, height, {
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
      return evaluateOoxmlPreset(ECMA376_PRESETS.trapezoid, width, height, {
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
      return evaluateOoxmlPreset(ECMA376_PRESETS.chevron, width, height, {
        adj: values[0] * (width / ss) * 100_000,
      }).path;
    },
  },
  [ShapePathFormulasKeys.MESSAGE]: {
    editable: true,
    defaultValue: [0.3, 0.2],
    range: [
      [0, 0.8],
      [0.1, 0.3],
    ],
    relative: ['left_bottom', 'bottom'],
    getBaseSize: [widthDim, heightDim],
    formula: (width, height, values = [0.3, 0.2]) =>
      generateMessage(width, height, values[0], values[1]),
  },
  [ShapePathFormulasKeys.ROUND_MESSAGE]: {
    formula: (width, height) => generateRoundMessage(width, height),
  },
};

// ============================================================================
// Zero-Deformation Compatibility & OOXML Adjustment Normalization
// ============================================================================

/**
 * Convert raw ECMA-376 OOXML `avLst` adjustments (standard 0..100000 scale) to
 * canonical editor ratio-space `keypoints` (`0..1`).
 *
 * Returns `null` whenever the OOXML preset cannot be reduced losslessly to the
 * target formula (for example, asymmetric multi-guide presets, non-square OOXML
 * `plus`, or out-of-domain adjustment values). Callers MUST drop `pathFormula`
 * and `keypoints` when `null` is returned and retain the evaluated `path + viewBox`.
 */
export function normalizeOoxmlShapeKeypoints(
  pathFormula: ShapePathFormulasKeys,
  rawAdjustments: Readonly<Record<string, number>> = {},
  width = 200,
  height = 200,
): number[] | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const ss = Math.min(width, height);

  switch (pathFormula) {
    case ShapePathFormulasKeys.ROUND_RECT:
    case ShapePathFormulasKeys.ROUND_RECT_SINGLE:
    case ShapePathFormulasKeys.CUT_RECT_SINGLE: {
      const adj = rawAdjustments.adj ?? 16_667;
      if (!Number.isFinite(adj) || adj < 0 || adj > 50_000) return null;
      return [adj / 100_000];
    }
    case ShapePathFormulasKeys.ROUND_RECT_SAMESIDE:
    case ShapePathFormulasKeys.ROUND_RECT_DIAGONAL:
    case ShapePathFormulasKeys.CUT_RECT_SAMESIDE: {
      const adj1 = rawAdjustments.adj1 ?? 16_667;
      const adj2 = rawAdjustments.adj2 ?? 0;
      if (!Number.isFinite(adj1) || !Number.isFinite(adj2)) return null;
      if (Math.abs(adj2) > 1 || adj1 < 0 || adj1 > 50_000) return null;
      return [adj1 / 100_000];
    }
    case ShapePathFormulasKeys.CUT_RECT_DIAGONAL: {
      const adj1 = rawAdjustments.adj1 ?? 0;
      const adj2 = rawAdjustments.adj2 ?? 16_667;
      if (!Number.isFinite(adj1) || !Number.isFinite(adj2)) return null;
      if (Math.abs(adj1) > 1 || adj2 < 0 || adj2 > 50_000) return null;
      return [adj2 / 100_000];
    }
    case ShapePathFormulasKeys.CUT_ROUND_RECT: {
      const adj1 = rawAdjustments.adj1 ?? 16_667;
      const adj2 = rawAdjustments.adj2 ?? 16_667;
      if (!Number.isFinite(adj1) || !Number.isFinite(adj2)) return null;
      if (Math.abs(adj1 - adj2) > 1 || adj1 < 0 || adj1 > 50_000) return null;
      return [adj1 / 100_000];
    }
    case ShapePathFormulasKeys.L: {
      const adj1 = rawAdjustments.adj1 ?? 50_000;
      const adj2 = rawAdjustments.adj2 ?? 50_000;
      if (!Number.isFinite(adj1) || !Number.isFinite(adj2)) return null;
      if (Math.abs(adj1 - adj2) > 1 || adj1 < 5_000 || adj1 > 100_000) return null;
      return [adj1 / 100_000];
    }
    case ShapePathFormulasKeys.RING_RECT: {
      const adj1 = rawAdjustments.adj1 ?? rawAdjustments.adj ?? 12_500;
      if (!Number.isFinite(adj1) || adj1 < 5_000 || adj1 > 50_000) return null;
      return [adj1 / 100_000];
    }
    case ShapePathFormulasKeys.DONUT: {
      const adj = rawAdjustments.adj ?? 25_000;
      if (!Number.isFinite(adj) || adj < 5_000 || adj > 50_000) return null;
      return [adj / 100_000];
    }
    case ShapePathFormulasKeys.TRIANGLE: {
      const adj = rawAdjustments.adj ?? 50_000;
      if (!Number.isFinite(adj) || adj < 0 || adj > 100_000) return null;
      return [adj / 100_000];
    }
    case ShapePathFormulasKeys.DIAGSTRIPE: {
      const adj = rawAdjustments.adj ?? 50_000;
      if (!Number.isFinite(adj) || adj < 0 || adj > 95_000) return null;
      return [adj / 100_000];
    }
    case ShapePathFormulasKeys.PLUS: {
      const adj = rawAdjustments.adj ?? 25_000;
      if (!Number.isFinite(adj) || adj < 0 || adj > 50_000) return null;
      // Non-square OOXML plus scales corner cutouts by `ss`, whereas editor plus keeps uniform arm thickness.
      if (Math.abs(width - height) > 1e-3) return null;
      const k = 1 - (2 * adj) / 100_000;
      if (k < 0.05 - EPS || k > 1 + EPS) return null;
      return [Math.min(1, Math.max(0.05, k))];
    }
    case ShapePathFormulasKeys.PARALLELOGRAM_LEFT: {
      const adj = rawAdjustments.adj ?? 25_000;
      if (!Number.isFinite(adj) || adj < 0) return null;
      const k = (adj / 100_000) * (ss / width);
      if (k < 0 || k > 0.95 + EPS) return null;
      return [Math.min(0.95, k)];
    }
    case ShapePathFormulasKeys.TRAPEZOID: {
      const adj = rawAdjustments.adj ?? 25_000;
      if (!Number.isFinite(adj) || adj < 0) return null;
      const k = (adj / 100_000) * (ss / width);
      if (k < 0 || k > 0.5 + EPS) return null;
      return [Math.min(0.5, k)];
    }
    case ShapePathFormulasKeys.INDICATOR: {
      const adj = rawAdjustments.adj ?? 50_000;
      if (!Number.isFinite(adj) || adj < 0) return null;
      const k = (adj / 100_000) * (ss / width);
      if (k < 0 || k > 0.95 + EPS) return null;
      return [Math.min(0.95, k)];
    }
    case ShapePathFormulasKeys.PARALLELOGRAM_RIGHT:
    case ShapePathFormulasKeys.BULLET:
    case ShapePathFormulasKeys.MESSAGE:
    case ShapePathFormulasKeys.ROUND_MESSAGE:
      return null;
  }
}

export function isValidGeneratedShapePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.trim().length > 0 &&
    !/\b(?:NaN|Infinity|undefined)\b/.test(path)
  );
}

/**
 * Strict eligibility gate deciding whether an existing shape may recompute its
 * SVG `path` from its registered parametric formula without risking silent
 * deformation on legacy or non-losslessly-mapped courseware shapes.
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

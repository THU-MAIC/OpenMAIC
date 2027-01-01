import { validateSvgPath, RENDER_PATH_LIMITS } from '@openmaic/geometry';
import { SVGPathData } from 'svg-pathdata';
import arcToBezier from 'svg-arc-to-cubic-bezier';

const COMMAND_LETTERS: Readonly<Record<number, string>> = {
  [SVGPathData.CLOSE_PATH]: 'Z',
  [SVGPathData.MOVE_TO]: 'M',
  [SVGPathData.HORIZ_LINE_TO]: 'H',
  [SVGPathData.VERT_LINE_TO]: 'V',
  [SVGPathData.LINE_TO]: 'L',
  [SVGPathData.CURVE_TO]: 'C',
  [SVGPathData.SMOOTH_CURVE_TO]: 'S',
  [SVGPathData.QUAD_TO]: 'Q',
  [SVGPathData.SMOOTH_QUAD_TO]: 'T',
  [SVGPathData.ARC]: 'A',
};

const DRAWABLE_ANCHOR_TYPES = new Set(['M', 'L', 'Q', 'C']);

const EMPTY_RANGE = Object.freeze({ minX: 0, minY: 0, maxX: 0, maxY: 0 });

/**
 * Validate and parse an SVG path `d` attribute into labeled commands.
 */
export function parseSvgPath(d: string) {
  const validation = validateSvgPath(d, RENDER_PATH_LIMITS);
  if (!validation.ok) {
    throw new Error(`${validation.error.field}: ${validation.error.message}`);
  }
  const pathData = new SVGPathData(validation.commands);
  return pathData.commands.map((command) => ({
    ...command,
    type: COMMAND_LETTERS[command.type],
  }));
}

export type SvgPath = ReturnType<typeof parseSvgPath>;

type SvgPoint =
  | {
      type: string;
      x: number;
      y: number;
      relative: boolean;
      close?: never;
      curve?:
        | { type: 'quadratic'; x1: number; y1: number }
        | { type: 'cubic'; x1: number; y1: number; x2: number; y2: number };
    }
  | { type: string; close: true };

export type SvgPoints = SvgPoint[];

/**
 * Normalize an SVG path into absolute drawing primitives for custom geometry export,
 * converting elliptical arcs (A) into cubic Bezier segments.
 *
 * Malformed paths return an empty list so a single bad shape never aborts export.
 */
export function toPoints(d: string): SvgPoints {
  let normalized: SVGPathData;
  try {
    const validation = validateSvgPath(d, RENDER_PATH_LIMITS);
    if (!validation.ok) return [];
    normalized = new SVGPathData(validation.commands).toAbs().normalizeHVZ(false).normalizeST();
  } catch {
    return [];
  }

  const output: SvgPoints = [];
  let subpathAnchor: { x: number; y: number } | undefined;

  for (const cmd of normalized.commands) {
    const letter = COMMAND_LETTERS[cmd.type];

    if (cmd.type === SVGPathData.MOVE_TO) {
      subpathAnchor = { x: cmd.x, y: cmd.y };
    } else if (
      cmd.type !== SVGPathData.CLOSE_PATH &&
      output.at(-1)?.close &&
      subpathAnchor !== undefined
    ) {
      // Drawing after closepath implicitly resumes from the subpath start.
      output.push({
        type: 'M',
        x: subpathAnchor.x,
        y: subpathAnchor.y,
        relative: false,
      });
    }

    switch (cmd.type) {
      case SVGPathData.MOVE_TO:
      case SVGPathData.LINE_TO:
        output.push({
          type: letter,
          x: cmd.x,
          y: cmd.y,
          relative: cmd.relative,
        });
        break;

      case SVGPathData.CURVE_TO:
        output.push({
          type: letter,
          x: cmd.x,
          y: cmd.y,
          relative: cmd.relative,
          curve: {
            type: 'cubic',
            x1: cmd.x1,
            y1: cmd.y1,
            x2: cmd.x2,
            y2: cmd.y2,
          },
        });
        break;

      case SVGPathData.QUAD_TO:
        output.push({
          type: letter,
          x: cmd.x,
          y: cmd.y,
          relative: cmd.relative,
          curve: {
            type: 'quadratic',
            x1: cmd.x1,
            y1: cmd.y1,
          },
        });
        break;

      case SVGPathData.ARC: {
        const anchor = output.at(-1);
        if (!anchor || anchor.close || !DRAWABLE_ANCHOR_TYPES.has(anchor.type)) {
          break;
        }
        const segments = arcToBezier({
          px: anchor.x,
          py: anchor.y,
          cx: cmd.x,
          cy: cmd.y,
          rx: cmd.rX,
          ry: cmd.rY,
          xAxisRotation: cmd.xRot,
          largeArcFlag: cmd.lArcFlag,
          sweepFlag: cmd.sweepFlag,
        });
        for (const seg of segments) {
          output.push({
            type: 'C',
            x: seg.x,
            y: seg.y,
            relative: false,
            curve: {
              type: 'cubic',
              x1: seg.x1,
              y1: seg.y1,
              x2: seg.x2,
              y2: seg.y2,
            },
          });
        }
        break;
      }

      case SVGPathData.CLOSE_PATH:
        output.push({ type: letter, close: true });
        break;

      default:
        break;
    }
  }

  return output;
}

/**
 * Compute the bounding box of an SVG path, returning a zero range on invalid input.
 */
export function getSvgPathRange(path: string): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  try {
    const validation = validateSvgPath(path, RENDER_PATH_LIMITS);
    if (!validation.ok) return { ...EMPTY_RANGE };
    const { minX, minY, maxX, maxY } = new SVGPathData(validation.commands).getBounds();
    if (
      !Number.isFinite(minX) ||
      !Number.isFinite(minY) ||
      !Number.isFinite(maxX) ||
      !Number.isFinite(maxY)
    ) {
      return { ...EMPTY_RANGE };
    }
    return { minX, minY, maxX, maxY };
  } catch {
    return { ...EMPTY_RANGE };
  }
}

import { ShapePathFormulasKeys } from '@openmaic/dsl';
import {
  ECMA376_PRESETS,
  SHAPE_PATH_FORMULAS,
  canRecomputeShapeFormula,
  evaluateOoxmlPreset,
  formatCoord,
  isValidGeneratedShapePath,
  normalizeOoxmlShapeKeypoints,
  type Ecma376PresetName,
  type GeneratedShapeGeometry,
  type OoxmlPathCommand,
  type OoxmlPresetDefinition,
  type ShapePathFormula,
} from './ecma376Shapes';

export {
  ECMA376_PRESETS,
  SHAPE_PATH_FORMULAS,
  canRecomputeShapeFormula,
  evaluateOoxmlPreset,
  isValidGeneratedShapePath,
  normalizeOoxmlShapeKeypoints,
  type Ecma376PresetName,
  type GeneratedShapeGeometry,
  type OoxmlPathCommand,
  type OoxmlPresetDefinition,
  type ShapePathFormula,
};

export interface ShapePoolItem {
  viewBox: [number, number];
  path: string;
  special?: boolean;
  pathFormula?: ShapePathFormulasKeys;
  outlined?: boolean;
  pptxShapeType?: string;
  title?: string;
  withborder?: boolean;
}

export interface ShapeListItem {
  type: string;
  children: ShapePoolItem[];
}

const POOL_SIZE = 200;
const POOL_VIEWBOX: [number, number] = [POOL_SIZE, POOL_SIZE];

function presetPath(
  name: Ecma376PresetName,
  adjustments?: Readonly<Record<string, number>>,
): string {
  return evaluateOoxmlPreset(ECMA376_PRESETS[name], POOL_SIZE, POOL_SIZE, adjustments).path;
}

function formulaPath(key: ShapePathFormulasKeys, values?: number[]): string {
  const formula = SHAPE_PATH_FORMULAS[key];
  return formula.formula(POOL_SIZE, POOL_SIZE, values ?? formula.defaultValue);
}

function poolItem(path: string, extra?: Omit<ShapePoolItem, 'viewBox' | 'path'>): ShapePoolItem {
  return {
    viewBox: [...POOL_VIEWBOX],
    path,
    ...extra,
  };
}

/** Generate a regular polygon inscribed inside [0, size] x [0, size]. */
function regularPolygonPath(sides: number, startAngleDeg = -90): string {
  const c = POOL_SIZE / 2;
  const r = POOL_SIZE / 2;
  const parts: string[] = [];
  for (let i = 0; i < sides; i += 1) {
    const rad = ((startAngleDeg + (360 * i) / sides) * Math.PI) / 180;
    const x = c + r * Math.cos(rad);
    const y = c + r * Math.sin(rad);
    parts.push(`${i === 0 ? 'M' : 'L'} ${formatCoord(x)} ${formatCoord(y)}`);
  }
  parts.push('Z');
  return parts.join(' ');
}

/** Generate a symmetrical N-point star inscribed inside [0, size] x [0, size]. */
function starPath(points: number, innerRatio: number): string {
  const c = POOL_SIZE / 2;
  const outer = POOL_SIZE / 2;
  const inner = outer * innerRatio;
  const total = points * 2;
  const parts: string[] = [];
  for (let i = 0; i < total; i += 1) {
    const rad = ((-90 + (180 * i) / points) * Math.PI) / 180;
    const radius = i % 2 === 0 ? outer : inner;
    const x = c + radius * Math.cos(rad);
    const y = c + radius * Math.sin(rad);
    parts.push(`${i === 0 ? 'M' : 'L'} ${formatCoord(x)} ${formatCoord(y)}`);
  }
  parts.push('Z');
  return parts.join(' ');
}

/** Generate a closed polygon from [x, y] vertex pairs in [0, 200] space. */
function polygonPath(vertices: ReadonlyArray<readonly [number, number]>): string {
  return `${vertices
    .map(([x, y], index) => `${index === 0 ? 'M' : 'L'} ${formatCoord(x)} ${formatCoord(y)}`)
    .join(' ')} Z`;
}

/** Mirror polygon vertices horizontally across x = POOL_SIZE / 2. */
function mirrorX(
  vertices: ReadonlyArray<readonly [number, number]>,
): ReadonlyArray<readonly [number, number]> {
  return vertices.map(([x, y]) => [POOL_SIZE - x, y]);
}

const NOTCHED_RIGHT_ARROW_VERTS: ReadonlyArray<readonly [number, number]> = [
  [0, 50],
  [100, 50],
  [100, 0],
  [200, 100],
  [100, 200],
  [100, 150],
  [0, 150],
  [50, 100],
];

const RIGHT_ARROW_CALLOUT_VERTS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [80, 0],
  [80, 80],
  [120, 80],
  [120, 20],
  [200, 100],
  [120, 180],
  [120, 120],
  [80, 120],
  [80, 200],
  [0, 200],
];

const CHEVRON_RIGHT_VERTS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [120, 0],
  [200, 100],
  [120, 200],
  [0, 200],
  [80, 100],
];

const HOME_PLATE_RIGHT_VERTS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [140, 0],
  [200, 100],
  [140, 200],
  [0, 200],
];

const DART_RIGHT_VERTS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [200, 100],
  [0, 200],
  [60, 100],
];

const THIN_CHEVRON_RIGHT_VERTS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [80, 0],
  [200, 100],
  [80, 200],
  [0, 200],
  [120, 100],
];

const BENT_UP_ARROW_VERTS: ReadonlyArray<readonly [number, number]> = [
  [0, 200],
  [180, 200],
  [180, 40],
  [200, 40],
  [160, 0],
  [120, 40],
  [140, 40],
  [140, 160],
  [0, 160],
];

const BENT_RIGHT_ARROW_VERTS: ReadonlyArray<readonly [number, number]> = [
  [0, 200],
  [0, 20],
  [160, 20],
  [160, 0],
  [200, 40],
  [160, 80],
  [160, 60],
  [40, 60],
  [40, 200],
];

const LEFT_UP_ARROW_VERTS: ReadonlyArray<readonly [number, number]> = [
  [40, 180],
  [180, 180],
  [180, 40],
  [200, 40],
  [160, 0],
  [120, 40],
  [140, 40],
  [140, 140],
  [40, 140],
  [40, 120],
  [0, 160],
  [40, 200],
];

/**
 * Unified shape catalog built from ECMA-376 standard preset definitions and
 * clean procedural geometric builders. Every entry is evaluated in 200x200 space.
 */
export const SHAPE_LIST: ShapeListItem[] = [
  {
    type: '矩形',
    children: [
      poolItem(presetPath('rect'), { pptxShapeType: 'rect' }),
      poolItem(formulaPath(ShapePathFormulasKeys.ROUND_RECT), {
        pathFormula: ShapePathFormulasKeys.ROUND_RECT,
        pptxShapeType: 'roundRect',
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.CUT_RECT_SINGLE), {
        pathFormula: ShapePathFormulasKeys.CUT_RECT_SINGLE,
        pptxShapeType: 'snip1Rect',
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.CUT_RECT_SAMESIDE), {
        pathFormula: ShapePathFormulasKeys.CUT_RECT_SAMESIDE,
        pptxShapeType: 'snip2SameRect',
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.CUT_RECT_DIAGONAL), {
        pathFormula: ShapePathFormulasKeys.CUT_RECT_DIAGONAL,
        pptxShapeType: 'snip2DiagRect',
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.CUT_ROUND_RECT), {
        pathFormula: ShapePathFormulasKeys.CUT_ROUND_RECT,
        pptxShapeType: 'snipRoundRect',
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.ROUND_RECT_SINGLE), {
        pathFormula: ShapePathFormulasKeys.ROUND_RECT_SINGLE,
        pptxShapeType: 'round1Rect',
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.ROUND_RECT_SAMESIDE), {
        pathFormula: ShapePathFormulasKeys.ROUND_RECT_SAMESIDE,
        pptxShapeType: 'round2SameRect',
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.ROUND_RECT_DIAGONAL), {
        pathFormula: ShapePathFormulasKeys.ROUND_RECT_DIAGONAL,
        pptxShapeType: 'round2DiagRect',
      }),
    ],
  },

  {
    type: '常用形状',
    children: [
      poolItem(presetPath('ellipse'), { pptxShapeType: 'ellipse' }),
      poolItem(formulaPath(ShapePathFormulasKeys.TRIANGLE), {
        pathFormula: ShapePathFormulasKeys.TRIANGLE,
        pptxShapeType: 'triangle',
      }),
      poolItem(presetPath('rtTriangle')),
      poolItem(formulaPath(ShapePathFormulasKeys.PARALLELOGRAM_LEFT), {
        pathFormula: ShapePathFormulasKeys.PARALLELOGRAM_LEFT,
        pptxShapeType: 'parallelogram',
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.PARALLELOGRAM_RIGHT), {
        pathFormula: ShapePathFormulasKeys.PARALLELOGRAM_RIGHT,
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.TRAPEZOID), {
        pathFormula: ShapePathFormulasKeys.TRAPEZOID,
        pptxShapeType: 'trapezoid',
      }),
      poolItem(presetPath('diamond')),
      poolItem(formulaPath(ShapePathFormulasKeys.BULLET), {
        pathFormula: ShapePathFormulasKeys.BULLET,
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.INDICATOR), {
        pathFormula: ShapePathFormulasKeys.INDICATOR,
        pptxShapeType: 'chevron',
      }),
      poolItem(presetPath('pie'), { pptxShapeType: 'pie' }),
      poolItem(presetPath('chord')),
      poolItem(regularPolygonPath(5)),
      poolItem(regularPolygonPath(6, 0)),
      poolItem(regularPolygonPath(6, -90)),
      poolItem(regularPolygonPath(8, 22.5)),
      poolItem(regularPolygonPath(12, 15)),
      poolItem(presetPath('flowChartDelay')),
      poolItem(presetPath('flowChartTerminator')),
      poolItem(presetPath('flowChartManualInput')),
      poolItem(presetPath('flowChartDocument')),
      poolItem(formulaPath(ShapePathFormulasKeys.DIAGSTRIPE), {
        pathFormula: ShapePathFormulasKeys.DIAGSTRIPE,
        pptxShapeType: 'diagStripe',
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.PLUS), {
        pathFormula: ShapePathFormulasKeys.PLUS,
        pptxShapeType: 'plus',
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.L), {
        pathFormula: ShapePathFormulasKeys.L,
        pptxShapeType: 'corner',
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.RING_RECT), {
        pathFormula: ShapePathFormulasKeys.RING_RECT,
        pptxShapeType: 'frame',
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.DONUT), {
        pathFormula: ShapePathFormulasKeys.DONUT,
        pptxShapeType: 'donut',
      }),
      poolItem(presetPath('mathPlus'), { pptxShapeType: 'mathPlus' }),
      poolItem(presetPath('mathMinus'), { pptxShapeType: 'mathMinus' }),
      poolItem(presetPath('mathMultiply'), { pptxShapeType: 'mathMultiply' }),
      poolItem(presetPath('mathDivide'), { pptxShapeType: 'mathDivide' }),
      poolItem(presetPath('mathEqual'), { pptxShapeType: 'mathEqual' }),
      poolItem(presetPath('mathNotEqual'), { pptxShapeType: 'mathNotEqual' }),
      poolItem(formulaPath(ShapePathFormulasKeys.MESSAGE), {
        pathFormula: ShapePathFormulasKeys.MESSAGE,
      }),
      poolItem(formulaPath(ShapePathFormulasKeys.ROUND_MESSAGE), {
        pathFormula: ShapePathFormulasKeys.ROUND_MESSAGE,
      }),
      poolItem(starPath(4, 0.25)),
      poolItem(starPath(5, 0.4)),
      poolItem(starPath(6, 0.5)),
      poolItem(starPath(8, 0.65)),
      poolItem(presetPath('moon')),
      poolItem(presetPath('lightningBolt')),
      poolItem(`${presetPath('ellipse')} M 30 30 L 170 170 M 170 30 L 30 170`, {
        withborder: true,
      }),
      poolItem(`${presetPath('ellipse')} M 0 100 L 200 100 M 100 0 L 100 200`, {
        withborder: true,
      }),
      poolItem(presetPath('flowChartMagneticDrum'), {
        withborder: true,
        pptxShapeType: 'flowChartMagneticDrum',
      }),
      poolItem(presetPath('can'), { withborder: true }),
      poolItem(presetPath('cube'), { withborder: true }),
    ],
  },

  {
    type: '箭头',
    children: [
      poolItem(presetPath('upArrow')),
      poolItem(presetPath('downArrow')),
      poolItem(presetPath('leftArrow')),
      poolItem(presetPath('rightArrow')),
      poolItem(presetPath('upDownArrow')),
      poolItem(presetPath('leftRightArrow')),
      poolItem(presetPath('quadArrow')),
      poolItem(polygonPath(mirrorX(NOTCHED_RIGHT_ARROW_VERTS))),
      poolItem(polygonPath(NOTCHED_RIGHT_ARROW_VERTS)),
      poolItem(polygonPath(mirrorX(RIGHT_ARROW_CALLOUT_VERTS))),
      poolItem(polygonPath(RIGHT_ARROW_CALLOUT_VERTS)),
      poolItem(polygonPath(CHEVRON_RIGHT_VERTS)),
      poolItem(polygonPath(mirrorX(CHEVRON_RIGHT_VERTS))),
      poolItem(polygonPath(HOME_PLATE_RIGHT_VERTS)),
      poolItem(polygonPath(mirrorX(HOME_PLATE_RIGHT_VERTS))),
      poolItem(polygonPath(DART_RIGHT_VERTS)),
      poolItem(polygonPath(mirrorX(DART_RIGHT_VERTS))),
      poolItem(polygonPath(THIN_CHEVRON_RIGHT_VERTS)),
      poolItem(polygonPath(mirrorX(THIN_CHEVRON_RIGHT_VERTS))),
      poolItem(polygonPath(BENT_UP_ARROW_VERTS)),
      poolItem(polygonPath(BENT_RIGHT_ARROW_VERTS)),
      poolItem(polygonPath(LEFT_UP_ARROW_VERTS)),
    ],
  },

  {
    type: '其他形状',
    children: [
      poolItem(
        'M 100 185 C 100 185 15 130 15 65 A 45 45 0 0 1 100 45 A 45 45 0 0 1 185 65 C 185 130 100 185 100 185 Z',
      ),
      poolItem(starPath(5, 0.382)),
      poolItem('M 45 160 A 35 35 0 0 1 40 92 A 50 50 0 0 1 135 72 A 40 40 0 0 1 160 160 Z'),
      poolItem(presetPath('lightningBolt')),
      poolItem(
        polygonPath([
          [100, 10],
          [185, 45],
          [185, 115],
          [100, 190],
          [15, 115],
          [15, 45],
        ]),
      ),
      poolItem(
        polygonPath([
          [20, 10],
          [40, 10],
          [40, 30],
          [180, 30],
          [150, 75],
          [180, 120],
          [40, 120],
          [40, 190],
          [20, 190],
        ]),
      ),
      poolItem(
        polygonPath([
          [25, 15],
          [175, 15],
          [175, 35],
          [120, 100],
          [175, 165],
          [175, 185],
          [25, 185],
          [25, 165],
          [80, 100],
          [25, 35],
        ]),
      ),
      poolItem(
        polygonPath([
          [20, 20],
          [115, 20],
          [190, 95],
          [115, 180],
          [20, 105],
        ]),
      ),
    ],
  },

  {
    type: '线性',
    children: [
      poolItem(presetPath('noSmoking'), { outlined: true }),
      poolItem(presetPath('rightArrow', { adj1: 20000, adj2: 35000 }), { outlined: true }),
      poolItem(presetPath('upArrow', { adj1: 20000, adj2: 35000 }), { outlined: true }),
      poolItem(presetPath('leftArrow', { adj1: 20000, adj2: 35000 }), { outlined: true }),
      poolItem(presetPath('downArrow', { adj1: 20000, adj2: 35000 }), { outlined: true }),
      poolItem(presetPath('mathMultiply', { adj1: 12000 }), { outlined: true }),
      poolItem(
        'M 10 35 L 190 35 L 190 55 L 10 55 Z M 10 90 L 190 90 L 190 110 L 10 110 Z M 10 145 L 190 145 L 190 165 L 10 165 Z',
        { outlined: true },
      ),
      poolItem(`${presetPath('rect')} M 15 15 L 100 100 L 185 15`, {
        outlined: true,
        withborder: true,
      }),
    ],
  },
];

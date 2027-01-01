import { describe, expect, it } from 'vitest';
import { ShapePathFormulasKeys } from '@openmaic/dsl';
import { validateShapeGeometry } from '../../geometry/src/index';
import {
  SHAPE_LIST,
  SHAPE_PATH_FORMULAS,
  evaluateOoxmlPreset,
  normalizeOoxmlShapeKeypoints,
} from '../src/openmaic/configs/shapes';
import { parseXml } from '../src/parser/XmlParser';
import { parseShapeNode } from '../src/model/nodes/ShapeNode';
import { renderShape } from '../src/serializer/shapeSerializer';
import { transformParsedToSlides } from '../src/import-pipeline/transformParsedToSlides';
import { createMockImportContext } from '../src/import-pipeline/mockContext';
import { minimalCtx } from './helpers';

async function importPresetWithAdj(
  preset: string,
  cx: number,
  cy: number,
  adjustments: Record<string, number>,
) {
  const gdXml = Object.entries(adjustments)
    .map(([name, val]) => `<a:gd name="${name}" fmla="val ${val}"/>`)
    .join('');
  const xml = `<p:sp xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
    <p:nvSpPr><p:cNvPr id="42" name="${preset}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
    <p:spPr>
      <a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
      <a:prstGeom prst="${preset}"><a:avLst>${gdXml}</a:avLst></a:prstGeom>
      <a:solidFill><a:srgbClr val="3B82F6"/></a:solidFill>
    </p:spPr>
    <p:txBody><a:bodyPr/><a:p/></p:txBody>
  </p:sp>`;

  const parsedShape = await renderShape(parseShapeNode(parseXml(xml)), minimalCtx(), 0);
  const { slides } = await transformParsedToSlides(
    {
      size: { width: 960, height: 540 },
      themeColors: [],
      slides: [
        {
          fill: { type: 'color', value: '#ffffff' },
          note: '',
          layoutElements: [],
          elements: [parsedShape],
        },
      ],
    } as Parameters<typeof transformParsedToSlides>[0],
    createMockImportContext({ viewportWidth: 1280 }),
  );
  return { parsedShape, element: slides[0].elements[0] };
}

describe('ECMA-376 shape catalog and formula registry', () => {
  it('covers all 21 frozen ShapePathFormulasKeys and validates every SHAPE_LIST entry', () => {
    const allKeys = Object.values(ShapePathFormulasKeys);
    expect(allKeys).toHaveLength(21);
    expect(Object.keys(SHAPE_PATH_FORMULAS).sort()).toEqual([...allKeys].sort());

    const poolFormulas = new Set<string>();
    const pptxTypes = new Set<string>();

    for (const group of SHAPE_LIST) {
      expect(group.children.length).toBeGreaterThan(0);
      for (const item of group.children) {
        if (item.pathFormula) poolFormulas.add(item.pathFormula);
        if (item.pptxShapeType) pptxTypes.add(item.pptxShapeType);

        const validation = validateShapeGeometry({
          width: item.viewBox[0],
          height: item.viewBox[1],
          viewBox: item.viewBox,
          path: item.path,
        });
        expect(validation.ok, `invalid pool path in ${group.type}: ${item.path}`).toBe(true);
      }
    }

    expect([...poolFormulas].sort()).toEqual([...allKeys].sort());
    for (const expectedPreset of [
      'rect',
      'roundRect',
      'snip1Rect',
      'snip2SameRect',
      'snip2DiagRect',
      'snipRoundRect',
      'round1Rect',
      'round2SameRect',
      'round2DiagRect',
      'ellipse',
      'triangle',
      'parallelogram',
      'trapezoid',
      'chevron',
      'pie',
      'diagStripe',
      'plus',
      'corner',
      'frame',
      'donut',
      'mathPlus',
      'mathMinus',
      'mathMultiply',
      'mathDivide',
      'mathEqual',
      'mathNotEqual',
      'flowChartMagneticDrum',
    ]) {
      expect(pptxTypes.has(expectedPreset), `missing pptxShapeType ${expectedPreset}`).toBe(true);
    }
  });

  it('converts OOXML geometric-ray angles to ellipse-parametric angles for unequal-radii arcs', () => {
    // Starting at (200, 50) on an ellipse with center (100, 50) and radii (100, 50),
    // sweeping 0° -> 45° must end on the 45° ray from center: ~(144.721, 94.721).
    const { path } = evaluateOoxmlPreset(
      {
        pathLst: [
          { op: 'moveTo', x: 'r', y: 'vc' },
          { op: 'arcTo', wR: 'wd2', hR: 'hd2', stAng: 0, swAng: 'cd8' },
          { op: 'arcTo', wR: 'wd2', hR: 'hd2', stAng: 'cd8', swAng: 'cd4' },
        ],
      },
      200,
      100,
    );

    const arcs = [
      ...path.matchAll(/A\s+([\d.]+)\s+([\d.]+)\s+0\s+([01])\s+([01])\s+([\d.]+)\s+([\d.]+)/g),
    ];
    expect(arcs).toHaveLength(2);

    const [, rx1, ry1, , , x1, y1] = arcs[0];
    expect(Number(rx1)).toBe(100);
    expect(Number(ry1)).toBe(50);
    expect(Number(x1)).toBeCloseTo(144.721, 3);
    expect(Number(y1)).toBeCloseTo(94.721, 3);

    // Continuing 45° -> 135° from the non-cardinal start angle ends at ~(55.279, 94.721).
    const [, , , , , x2, y2] = arcs[1];
    expect(Number(x2)).toBeCloseTo(55.279, 3);
    expect(Number(y2)).toBeCloseTo(94.721, 3);
  });
});

describe('normalizeOoxmlShapeKeypoints lossless OOXML mapping', () => {
  it('maps standard 0..100000 OOXML adjustments to canonical 0..1 ratios (G08-G10)', () => {
    expect(normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.ROUND_RECT, { adj: 50_000 })).toEqual(
      [0.5],
    );
    expect(normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.TRIANGLE, { adj: 50_000 })).toEqual([
      0.5,
    ]);
    expect(normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.DONUT, { adj: 25_000 })).toEqual([
      0.25,
    ]);
    expect(
      normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.CUT_RECT_DIAGONAL, {
        adj1: 0,
        adj2: 20_000,
      }),
    ).toEqual([0.2]);
    expect(
      normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.CUT_ROUND_RECT, {
        adj1: 20_000,
        adj2: 20_000,
      }),
    ).toEqual([0.2]);
    expect(
      normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.L, { adj1: 30_000, adj2: 30_000 }),
    ).toEqual([0.3]);
    expect(
      normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.PLUS, { adj: 25_000 }, 200, 200),
    ).toEqual([0.5]);
    expect(
      normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.TRAPEZOID, { adj: 40_000 }, 200, 100),
    ).toEqual([0.2]);
  });

  it('returns null when multi-guide or aspect-divergent OOXML presets are non-lossless (G11)', () => {
    expect(
      normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.CUT_RECT_DIAGONAL, {
        adj1: 15_000,
        adj2: 20_000,
      }),
    ).toBeNull();
    expect(
      normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.CUT_RECT_SAMESIDE, {
        adj1: 20_000,
        adj2: 10_000,
      }),
    ).toBeNull();
    expect(
      normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.ROUND_RECT_DIAGONAL, {
        adj1: 25_000,
        adj2: 10_000,
      }),
    ).toBeNull();
    expect(
      normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.CUT_ROUND_RECT, {
        adj1: 10_000,
        adj2: 30_000,
      }),
    ).toBeNull();
    expect(
      normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.L, { adj1: 20_000, adj2: 40_000 }),
    ).toBeNull();
    expect(
      normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.PLUS, { adj: 25_000 }, 300, 100),
    ).toBeNull();
    expect(
      normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.ROUND_RECT, { adj: 80_000 }),
    ).toBeNull();
  });

  it('emits canonical 0..1 keypoints end-to-end and drops pathFormula for non-lossless imports', async () => {
    // 1. Pill roundRect: adj=50000 -> canonical [0.5], NOT 1.0
    const pill = await importPresetWithAdj('roundRect', 2_540_000, 1_270_000, { adj: 50_000 });
    expect(pill.parsedShape.type).toBe('shape');
    if (pill.parsedShape.type !== 'shape' || pill.element.type !== 'shape') {
      throw new Error('Expected shape');
    }
    expect(pill.parsedShape.keypoints).toEqual({ adj: 0.5 });
    expect(pill.element.pathFormula).toBe(ShapePathFormulasKeys.ROUND_RECT);
    expect(pill.element.keypoints).toEqual([0.5]);

    // 2. Asymmetric snip2SameRect: adj1=20000, adj2=10000 -> static path + viewBox, no pathFormula
    const asymSnip = await importPresetWithAdj('snip2SameRect', 2_540_000, 1_270_000, {
      adj1: 20_000,
      adj2: 10_000,
    });
    if (asymSnip.element.type !== 'shape') throw new Error('Expected shape');
    expect(asymSnip.element.pathFormula).toBeUndefined();
    expect(asymSnip.element.keypoints).toBeUndefined();
    expect(validateShapeGeometry(asymSnip.element).ok).toBe(true);

    // 3. Non-square plus: drops pathFormula to preserve OOXML square-cutout silhouette
    const nonSquarePlus = await importPresetWithAdj('plus', 3_000_000, 1_000_000, {
      adj: 25_000,
    });
    if (nonSquarePlus.element.type !== 'shape') throw new Error('Expected shape');
    expect(nonSquarePlus.element.pathFormula).toBeUndefined();
    expect(nonSquarePlus.element.keypoints).toBeUndefined();
    expect(validateShapeGeometry(nonSquarePlus.element).ok).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import { ShapePathFormulasKeys, type PPTShapeElement } from '@openmaic/dsl';
import { validateShapeGeometry } from '@openmaic/geometry';
import { BUILTIN_SHAPE_PATH_FORMULAS, canRecomputeShapeFormula } from '@openmaic/editor/react';
import { SHAPE_LIST, SHAPE_PATH_FORMULAS, normalizeOoxmlShapeKeypoints } from '@/configs/shapes';

describe('root configs/shapes ECMA-376 parity and legacy deck compatibility', () => {
  it('keeps configs/shapes.ts in exact lockstep with @openmaic/editor formulas across all 21 frozen keys', () => {
    const keys = Object.values(ShapePathFormulasKeys);
    expect(keys).toHaveLength(21);
    expect(Object.keys(SHAPE_PATH_FORMULAS).sort()).toEqual([...keys].sort());
    expect(Object.keys(BUILTIN_SHAPE_PATH_FORMULAS).sort()).toEqual([...keys].sort());

    for (const key of keys) {
      const rootFormula = SHAPE_PATH_FORMULAS[key];
      const editorFormula = BUILTIN_SHAPE_PATH_FORMULAS[key];
      expect(editorFormula).toBeDefined();
      expect(rootFormula.editable ?? false).toBe(editorFormula.editable ?? false);
      expect(rootFormula.defaultValue).toEqual(editorFormula.defaultValue);
      expect(rootFormula.range).toEqual(editorFormula.range);

      const sampleValues = rootFormula.defaultValue ? [...rootFormula.defaultValue] : undefined;
      expect(rootFormula.formula(320, 140, sampleValues)).toBe(
        editorFormula.formula(320, 140, sampleValues),
      );
    }
  });

  it('produces valid geometry for every item exported in SHAPE_LIST', () => {
    expect(SHAPE_LIST.length).toBeGreaterThanOrEqual(5);
    for (const category of SHAPE_LIST) {
      for (const item of category.children) {
        const res = validateShapeGeometry({
          width: item.viewBox[0],
          height: item.viewBox[1],
          viewBox: item.viewBox,
          path: item.path,
        });
        expect(res.ok, `${category.type}: ${item.path}`).toBe(true);
      }
    }
  });

  it('protects legacy persisted courseware JSON payloads from silent distortion', () => {
    const legacyDeckShapes: PPTShapeElement[] = JSON.parse(
      JSON.stringify([
        {
          id: 'legacy-no-keypoints',
          type: 'shape',
          left: 20,
          top: 20,
          width: 240,
          height: 80,
          rotate: 0,
          viewBox: [200, 200],
          path: 'M 50 0 L 150 0 Q 200 0 200 50 L 200 150 Q 200 200 150 200 L 50 200 Q 0 200 0 150 L 0 50 Q 0 0 50 0 Z',
          pathFormula: 'roundRect',
          fill: '#dbeafe',
          fixedRatio: false,
        },
        {
          id: 'legacy-div50k-pill',
          type: 'shape',
          left: 20,
          top: 120,
          width: 240,
          height: 80,
          rotate: 0,
          viewBox: [180, 60],
          path: 'M 30 0 L 150 0 A 30 30 0 0 1 150 60 L 30 60 A 30 30 0 0 1 30 0 Z',
          pathFormula: 'roundRect',
          keypoints: [1.0],
          fill: '#fde68a',
          fixedRatio: false,
        },
      ]),
    );

    for (const shape of legacyDeckShapes) {
      expect(validateShapeGeometry(shape).ok).toBe(true);
      expect(canRecomputeShapeFormula(shape, BUILTIN_SHAPE_PATH_FORMULAS[shape.pathFormula!])).toBe(
        false,
      );
    }

    // Canonical OOXML pill normalizes to [0.5], which IS eligible.
    const normalizedPill = normalizeOoxmlShapeKeypoints(ShapePathFormulasKeys.ROUND_RECT, {
      adj: 50_000,
    });
    expect(normalizedPill).toEqual([0.5]);
    expect(
      canRecomputeShapeFormula(
        { ...legacyDeckShapes[1], keypoints: normalizedPill! },
        BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.ROUND_RECT],
      ),
    ).toBe(true);
  });
});

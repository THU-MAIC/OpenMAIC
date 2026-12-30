// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { fireEvent } from '@testing-library/dom';
import { ShapePathFormulasKeys, type PPTShapeElement } from '@openmaic/dsl';
import { validateShapeGeometry } from '@openmaic/geometry';
import { computeResize } from '../../src/react/core/resize';
import { ShapeKeypointHandles } from '../../src/react/handles/ShapeKeypointHandles';
import { useShapeKeypointGesture } from '../../src/react/useShapeKeypointGesture';
import {
  BUILTIN_SHAPE_PATH_FORMULAS,
  canRecomputeShapeFormula,
  evaluateOoxmlPreset,
} from '../../src/ui/adapters/shapeFormulas';
import type { EditIntent } from '../../src/react/types';

const FROZEN_KEYS = [
  'roundRect',
  'roundRectDiagonal',
  'roundRectSingle',
  'roundRectSameSide',
  'cutRectDiagonal',
  'cutRectSingle',
  'cutRectSameSide',
  'cutRoundRect',
  'message',
  'roundMessage',
  'L',
  'ringRect',
  'plus',
  'triangle',
  'parallelogramLeft',
  'parallelogramRight',
  'trapezoid',
  'bullet',
  'indicator',
  'donut',
  'diagStripe',
] as const;

function makeShape(overrides: Partial<PPTShapeElement> = {}): PPTShapeElement {
  return {
    id: 'shape-1',
    type: 'shape',
    left: 100,
    top: 100,
    width: 200,
    height: 100,
    rotate: 0,
    viewBox: [200, 100],
    path: 'M 0 0 L 200 0 L 200 100 L 0 100 Z',
    fill: '#dbeafe',
    fixedRatio: false,
    ...overrides,
  };
}

function KeypointHarness({
  element,
  onElementsChange,
}: {
  element: PPTShapeElement;
  onElementsChange: (intents: EditIntent[]) => void;
}) {
  const { shapeKeypointDrag, onShapeKeypointPointerDown } = useShapeKeypointGesture({
    scale: 1,
    shapePathFormulas: BUILTIN_SHAPE_PATH_FORMULAS,
    selectedElementId: element.id,
    onElementsChange,
  });

  return (
    <>
      <ShapeKeypointHandles
        element={element}
        shapePathFormulas={BUILTIN_SHAPE_PATH_FORMULAS}
        viewportStyles={{ left: 0, top: 0, width: 1000, height: 562 }}
        canvasScale={1}
        onPointerDown={(index, event) => onShapeKeypointPointerDown(element, index, event)}
      />
      <button
        type="button"
        data-force-down=""
        onPointerDown={(event) => onShapeKeypointPointerDown(element, 0, event)}
      />
      {shapeKeypointDrag && <output data-preview={JSON.stringify(shapeKeypointDrag.props)} />}
    </>
  );
}

describe('BUILTIN_SHAPE_PATH_FORMULAS (ECMA-376 + custom parametric formulas)', () => {
  it('preserves all 21 frozen ShapePathFormulasKeys verbatim', () => {
    expect(Object.values(ShapePathFormulasKeys).sort()).toEqual([...FROZEN_KEYS].sort());
    expect(Object.keys(BUILTIN_SHAPE_PATH_FORMULAS).sort()).toEqual([...FROZEN_KEYS].sort());
  });

  it.each(FROZEN_KEYS)(
    'generates valid SVG geometry for %s across square, wide, and tall boxes',
    (key) => {
      const formula = BUILTIN_SHAPE_PATH_FORMULAS[key];
      expect(formula).toBeDefined();

      const boxes: Array<[number, number]> = [
        [200, 200],
        [400, 120],
        [120, 400],
      ];

      for (const [width, height] of boxes) {
        const samples: Array<number[] | undefined> = formula.editable
          ? [
              formula.defaultValue ? [...formula.defaultValue] : undefined,
              formula.range?.map(([min]) => min),
              formula.range?.map(([, max]) => max),
            ]
          : [undefined];

        for (const values of samples) {
          const path = formula.formula(width, height, values);
          const check = validateShapeGeometry({
            width,
            height,
            viewBox: [width, height],
            path,
          });
          expect(check.ok, `${key} @ ${width}x${height} values=${JSON.stringify(values)}`).toBe(
            true,
          );
          if (check.ok && check.bounds) {
            expect(check.bounds.minX).toBeGreaterThanOrEqual(-0.05);
            expect(check.bounds.minY).toBeGreaterThanOrEqual(-0.05);
            expect(check.bounds.maxX).toBeLessThanOrEqual(width + 0.05);
            expect(check.bounds.maxY).toBeLessThanOrEqual(height + 0.05);
          }
        }
      }
    },
  );

  it('matches exact geometric invariants for ECMA-376 and custom formulas', () => {
    // roundRect pill at k=0.5 on 400x100 -> circular arcs r=50
    const roundRectPill = BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.ROUND_RECT].formula(
      400,
      100,
      [0.5],
    );
    expect(roundRectPill).toContain('A 50 50 0 0 1');

    // cutRectDiagonal at k=0.2 on 200x100 -> top-right (180,0)->(200,20) and bottom-left (20,100)->(0,80)
    const cutDiag = BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.CUT_RECT_DIAGONAL].formula(
      200,
      100,
      [0.2],
    );
    expect(cutDiag).toContain('L 180 0 L 200 20');
    expect(cutDiag).toContain('L 20 100 L 0 80');

    // triangle at k=0.25 on 400x100 -> apex (100, 0)
    expect(
      BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.TRIANGLE].formula(400, 100, [0.25]),
    ).toBe('M 0 100 L 100 0 L 400 100 Z');

    // trapezoid at k=0.2 on 400x100 -> top edge 80..320
    expect(
      BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.TRAPEZOID].formula(400, 100, [0.2]),
    ).toBe('M 0 100 L 80 0 L 320 0 L 400 100 Z');

    // donut uses two 180-deg arcs with opposite sweep flags (outer CW=1, inner CCW=0)
    const donut = BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.DONUT].formula(
      200,
      100,
      [0.25],
    );
    expect(donut).toContain('A 100 50 0 1 1');
    expect(donut).toContain('A 75 25 0 1 0');

    // message custom callout
    expect(
      BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.MESSAGE].formula(300, 200, [0.3, 0.25]),
    ).toBe('M 0 0 L 300 0 L 300 150 L 150 150 L 90 200 L 90 150 L 0 150 Z');

    // bullet custom pentagon
    expect(BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.BULLET].formula(200, 150, [0.4])).toBe(
      'M 100 0 L 0 60 L 0 150 L 200 150 L 200 60 Z',
    );

    // parallelogramRight custom skew
    expect(
      BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.PARALLELOGRAM_RIGHT].formula(
        200,
        100,
        [0.25],
      ),
    ).toBe('M 0 0 L 150 0 L 200 100 L 50 100 Z');
  });

  it('converts OOXML geometric-ray angles to ellipse-parametric angles for unequal-radii arcs', () => {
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
    expect(Number(arcs[0][5])).toBeCloseTo(144.721, 3);
    expect(Number(arcs[0][6])).toBeCloseTo(94.721, 3);
    expect(Number(arcs[1][5])).toBeCloseTo(55.279, 3);
    expect(Number(arcs[1][6])).toBeCloseTo(94.721, 3);
  });
});

describe('zero-deformation compatibility for persisted courseware shapes', () => {
  const viewport = { width: 1000, height: 562.5 };

  it('G01: preserves stored path + viewBox on non-uniform resize when keypoints are missing', () => {
    const legacyPath =
      'M 30 0 L 120 0 Q 150 0 150 30 L 150 45 Q 150 75 120 75 L 30 75 Q 0 75 0 45 L 0 30 Q 0 0 30 0 Z';
    const element = makeShape({
      width: 200,
      height: 100,
      viewBox: [150, 75],
      path: legacyPath,
      pathFormula: ShapePathFormulasKeys.ROUND_RECT,
      keypoints: undefined,
    });

    expect(
      canRecomputeShapeFormula(
        element,
        BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.ROUND_RECT],
        400,
        120,
      ),
    ).toBe(false);

    const resized = computeResize({
      element,
      handle: 'right-bottom',
      others: [],
      viewport,
      deltaCanvas: { x: 200, y: 20 },
      shapePathFormulas: BUILTIN_SHAPE_PATH_FORMULAS,
    });

    // Must NOT emit path or viewBox overwrites — preserves original geometry for affine scaling.
    expect(resized.props).toEqual({ left: 100, top: 100, width: 400, height: 120 });
    expect(resized.props.path).toBeUndefined();
    expect(resized.props.viewBox).toBeUndefined();
  });

  it('G02: preserves stored path + viewBox and hides handles for out-of-domain legacy /50000 keypoints', () => {
    const element = makeShape({
      width: 200,
      height: 100,
      viewBox: [150, 75],
      path: 'M 37.5 0 L 112.5 0 A 37.5 37.5 0 0 1 112.5 75 L 37.5 75 A 37.5 37.5 0 0 1 37.5 0 Z',
      pathFormula: ShapePathFormulasKeys.ROUND_RECT,
      keypoints: [1.0], // legacy /50000 pill exceeds roundRect max 0.5
    });

    const resized = computeResize({
      element,
      handle: 'right-bottom',
      others: [],
      viewport,
      deltaCanvas: { x: 100, y: 50 },
      shapePathFormulas: BUILTIN_SHAPE_PATH_FORMULAS,
    });

    expect(resized.props.path).toBeUndefined();
    expect(resized.props.viewBox).toBeUndefined();

    const onElementsChange = vi.fn<(intents: EditIntent[]) => void>();
    const { container } = render(
      <KeypointHarness element={element} onElementsChange={onElementsChange} />,
    );
    expect(container.querySelector('[data-shape-keypoint]')).toBeNull();

    const trigger = container.querySelector('[data-force-down]') as HTMLButtonElement;
    fireEvent.pointerDown(trigger, { pointerId: 1, clientX: 50, clientY: 50 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 90, clientY: 50 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 90, clientY: 50 });
    expect(onElementsChange).not.toHaveBeenCalled();
  });

  it('G03 & G04: rejects mismatched arity and non-finite keypoints on resize and handles', () => {
    const multiGuideElement = makeShape({
      pathFormula: ShapePathFormulasKeys.CUT_RECT_SAMESIDE,
      keypoints: [0.2, 0.1],
    });
    const missingParamMessage = makeShape({
      pathFormula: ShapePathFormulasKeys.MESSAGE,
      keypoints: [0.3],
    });
    const nanParamMessage = makeShape({
      pathFormula: ShapePathFormulasKeys.MESSAGE,
      keypoints: [0.3, Number.NaN],
    });

    for (const candidate of [multiGuideElement, missingParamMessage, nanParamMessage]) {
      const resized = computeResize({
        element: candidate,
        handle: 'right-bottom',
        others: [],
        viewport,
        deltaCanvas: { x: 80, y: 40 },
        shapePathFormulas: BUILTIN_SHAPE_PATH_FORMULAS,
      });
      expect(resized.props.path).toBeUndefined();
      expect(resized.props.viewBox).toBeUndefined();

      const { container } = render(
        <KeypointHarness element={candidate} onElementsChange={vi.fn()} />,
      );
      expect(container.querySelector('[data-shape-keypoint]')).toBeNull();
    }
  });

  it('G05: atomically commits keypoints, path, and [width, height] viewBox when dragging keypoint on legacy PT viewBox', () => {
    const element = makeShape({
      width: 200,
      height: 100,
      viewBox: [150, 75], // legacy PT coordinate space
      path: BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.ROUND_RECT].formula(150, 75, [0.2]),
      pathFormula: ShapePathFormulasKeys.ROUND_RECT,
      keypoints: [0.2],
    });

    const onElementsChange = vi.fn<(intents: EditIntent[]) => void>();
    const { container } = render(
      <KeypointHarness element={element} onElementsChange={onElementsChange} />,
    );
    const handle = container.querySelector('[data-shape-keypoint="shape-1:0"]') as HTMLElement;
    expect(handle).not.toBeNull();

    // Base size is min(200, 100) = 100. Dragging +15px moves keypoint from 0.2 -> 0.35.
    fireEvent.pointerDown(handle, { pointerId: 2, clientX: 20, clientY: 0 });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 35, clientY: 0 });

    const preview = JSON.parse(
      container.querySelector('output')?.getAttribute('data-preview') ?? '{}',
    );
    expect(preview.keypoints).toEqual([0.35]);
    expect(preview.viewBox).toEqual([200, 100]);
    expect(preview.path).toContain('A 35 35 0 0 1');

    fireEvent.pointerUp(window, { pointerId: 2, clientX: 35, clientY: 0 });
    expect(onElementsChange).toHaveBeenCalledTimes(1);
    expect(onElementsChange).toHaveBeenCalledWith([
      {
        type: 'element.update',
        id: 'shape-1',
        props: {
          keypoints: [0.35],
          path: preview.path,
          viewBox: [200, 100],
        },
      },
    ]);
  });

  it('G06: non-uniform resize on valid parametric roundRect preserves circular corner radius', () => {
    const element = makeShape({
      width: 200,
      height: 100,
      viewBox: [200, 100],
      path: BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.ROUND_RECT].formula(200, 100, [0.25]),
      pathFormula: ShapePathFormulasKeys.ROUND_RECT,
      keypoints: [0.25],
    });

    const resized = computeResize({
      element,
      handle: 'right',
      others: [],
      viewport,
      deltaCanvas: { x: 200, y: 0 },
      shapePathFormulas: BUILTIN_SHAPE_PATH_FORMULAS,
    });

    expect(resized.props.viewBox).toEqual([400, 100]);
    expect(resized.props.path).toContain('A 25 25 0 0 1');
    expect(resized.props.path).toContain('L 375 0');
  });

  it('G07: non-uniform resize on 0-param roundMessage recomputes path and viewBox without keypoints', () => {
    const element = makeShape({
      width: 200,
      height: 200,
      viewBox: [200, 200],
      path: BUILTIN_SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.ROUND_MESSAGE].formula(200, 200),
      pathFormula: ShapePathFormulasKeys.ROUND_MESSAGE,
      keypoints: undefined,
    });

    const resized = computeResize({
      element,
      handle: 'right-bottom',
      others: [],
      viewport,
      deltaCanvas: { x: 160, y: -80 },
      shapePathFormulas: BUILTIN_SHAPE_PATH_FORMULAS,
    });

    expect(resized.props.viewBox).toEqual([360, 120]);
    expect(resized.props.path).toBeDefined();
    expect(
      validateShapeGeometry({
        width: 360,
        height: 120,
        viewBox: resized.props.viewBox!,
        path: resized.props.path!,
      }).ok,
    ).toBe(true);
  });

  it('aborts recomputation and keeps prior geometry when a formula emits NaN or throws', () => {
    const element = makeShape({
      pathFormula: ShapePathFormulasKeys.ROUND_RECT,
      keypoints: [0.2],
    });

    const nanResize = computeResize({
      element,
      handle: 'right',
      others: [],
      viewport,
      deltaCanvas: { x: 50, y: 0 },
      shapePathFormulas: {
        [ShapePathFormulasKeys.ROUND_RECT]: {
          editable: true,
          range: [[0, 0.5]],
          formula: () => 'M NaN 0 L 10 10 Z',
        },
      },
    });
    expect(nanResize.props.path).toBeUndefined();
    expect(nanResize.props.viewBox).toBeUndefined();

    const throwingResize = computeResize({
      element,
      handle: 'right',
      others: [],
      viewport,
      deltaCanvas: { x: 50, y: 0 },
      shapePathFormulas: {
        [ShapePathFormulasKeys.ROUND_RECT]: {
          editable: true,
          range: [[0, 0.5]],
          formula: () => {
            throw new Error('boom');
          },
        },
      },
    });
    expect(throwingResize.props.path).toBeUndefined();
    expect(throwingResize.props.viewBox).toBeUndefined();
  });
});

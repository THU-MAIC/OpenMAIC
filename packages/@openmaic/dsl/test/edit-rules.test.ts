import { describe, it, expect } from 'vitest';
import Ajv from 'ajv';
import {
  AUTOMATED_EDIT_LIMITS,
  ELEMENT_EDIT_RANGES,
  ELEMENT_MIN_SIZE,
  autoSizedDimension,
  checkEditRange,
  describeEditRange,
  elementEditRanges,
  elementMinSize,
  normalizeGradientRotation,
  normalizeHueRotation,
  normalizeRotation,
} from '@openmaic/dsl';
import { generateSchema } from '../scripts/gen-schema.mjs';

describe('normalizeRotation', () => {
  it.each([
    [270, -90],
    [-450, -90],
    [360, 0],
    [-360, 0],
    [-180, 180],
    [180, 180],
    [540, 180],
    [0, 0],
    [45, 45],
    [-179.5, -179.5],
    [351.0425, 351.0425 - 360],
  ])('%s -> %s', (input, expected) => {
    const out = normalizeRotation(input);
    expect(out).toBeCloseTo(expected, 9);
    expect(Object.is(out, -0)).toBe(false);
    expect(out > -180 && out <= 180).toBe(true);
  });

  it.each([NaN, Infinity, -Infinity])('rejects %s', (input) => {
    expect(() => normalizeRotation(input)).toThrow(RangeError);
  });
});

describe('normalizeGradientRotation / normalizeHueRotation', () => {
  it.each([
    [0, 0],
    [360, 0],
    [-90, 270],
    [450, 90],
    [-720, 0],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeGradientRotation(input)).toBe(expected);
    expect(normalizeHueRotation(input)).toBe(expected);
  });

  it('rejects non-finite input', () => {
    expect(() => normalizeGradientRotation(NaN)).toThrow(RangeError);
    expect(() => normalizeHueRotation(Infinity)).toThrow(RangeError);
  });
});

describe('element edit ranges', () => {
  it('keeps the per-type resize minimums', () => {
    expect(ELEMENT_MIN_SIZE).toEqual({
      text: 40,
      image: 20,
      shape: 20,
      chart: 200,
      table: 30,
      video: 250,
      audio: 20,
      latex: 20,
    });
    expect(elementMinSize('code')).toBe(20);
  });

  it('applies the automated safety limits only when asked', () => {
    const interactive = elementEditRanges('text');
    expect(interactive.left).toBeUndefined();
    expect(interactive.width).toEqual({ minimum: 40, unit: 'canvas units', format: 'number' });

    const automated = elementEditRanges('text', { automated: true });
    expect(automated.left).toEqual(AUTOMATED_EDIT_LIMITS.coordinate);
    expect(automated.width).toMatchObject({ minimum: 40, maximum: 20000 });
  });

  it('uses the line stroke range for line width and has no line height', () => {
    const line = elementEditRanges('line', { automated: true });
    expect(line.width).toBe(ELEMENT_EDIT_RANGES.lineStroke);
    expect(line.height).toBeUndefined();
  });

  it('puts line height at [0.9, 3], under text/ for shapes', () => {
    expect(elementEditRanges('text').lineHeight).toMatchObject({ minimum: 0.9, maximum: 3 });
    expect(elementEditRanges('shape')['text/lineHeight']).toMatchObject({
      minimum: 0.9,
      maximum: 3,
    });
    expect(elementEditRanges('shape').lineHeight).toBeUndefined();
  });

  it('lists type-specific fields only on their type', () => {
    expect(elementEditRanges('image').radius).toBeDefined();
    expect(elementEditRanges('image')['filters/brightness']).toMatchObject({
      format: 'unitless-numeric-string',
    });
    expect(elementEditRanges('text').radius).toBeUndefined();
    expect(elementEditRanges('code').fontSize).toMatchObject({ minimum: 8, maximum: 200 });
    expect(elementEditRanges('text').fontSize).toBeUndefined();
    expect(elementEditRanges('shape')['gradient/colors/*/pos']).toMatchObject({
      minimum: 0,
      maximum: 100,
    });
  });

  it('leaves out the auto-sized dimension of text', () => {
    expect(elementEditRanges('text').height).toBeUndefined();
    expect(elementEditRanges('text').width).toBeDefined();
    expect(elementEditRanges('text', { vertical: true }).width).toBeUndefined();
    expect(elementEditRanges('text', { vertical: true }).height).toBeDefined();
    expect(elementEditRanges('shape').height).toBeDefined();
  });

  it('lists only the fields each type has', () => {
    expect(Object.keys(elementEditRanges('image'))).not.toContain('opacity');
    expect(Object.keys(elementEditRanges('line'))).toEqual(['width', 'shadow/blur']);
    expect(Object.keys(elementEditRanges('latex'))).toEqual(['width', 'height']);
    expect(Object.keys(elementEditRanges('code'))).toEqual(['width', 'height', 'fontSize']);
  });

  it('ignores inherited object keys in the element type', () => {
    for (const type of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(elementMinSize(type)).toBe(20);
      const ranges = elementEditRanges(type);
      expect(Object.keys(ranges)).toEqual(['width', 'height']);
      expect(checkEditRange(ranges.width, -5)).toBe('below-minimum');
    }
  });

  it('names the auto-sized dimension of text', () => {
    expect(autoSizedDimension({ type: 'text' })).toBe('height');
    expect(autoSizedDimension({ type: 'text', vertical: true })).toBe('width');
    expect(autoSizedDimension({ type: 'shape' })).toBeNull();
  });
});

describe('checkEditRange', () => {
  const r = ELEMENT_EDIT_RANGES;
  it('accepts inclusive bounds', () => {
    expect(checkEditRange(r.opacity, 0)).toBeNull();
    expect(checkEditRange(r.opacity, 1)).toBeNull();
    expect(checkEditRange(r.lineStroke, 1)).toBeNull();
    expect(checkEditRange(r.lineStroke, 100)).toBeNull();
    expect(checkEditRange(r.lineHeight, 0.9)).toBeNull();
  });

  it('reports which bound failed', () => {
    expect(checkEditRange(r.opacity, 1.1)).toBe('above-maximum');
    expect(checkEditRange(r.opacity, -0.1)).toBe('below-minimum');
    expect(checkEditRange(r.lineHeight, 0.5)).toBe('below-minimum');
    expect(checkEditRange(elementEditRanges('text').width, 39)).toBe('below-minimum');
  });

  it('rejects wrong types and non-finite numbers as format errors', () => {
    expect(checkEditRange(r.opacity, '0.5')).toBe('format');
    expect(checkEditRange(r.opacity, NaN)).toBe('format');
    expect(checkEditRange(r.shadowBlur, Infinity)).toBe('format');
  });

  it('requires unitless numeric strings for filters', () => {
    const brightness = elementEditRanges('image')['filters/brightness'];
    expect(checkEditRange(brightness, '120')).toBeNull();
    expect(checkEditRange(brightness, '120%')).toBe('format');
    expect(checkEditRange(brightness, 120)).toBe('format');
    expect(checkEditRange(brightness, '1001')).toBe('above-maximum');
  });

  it('checks array lengths for gradient stops', () => {
    expect(checkEditRange(r.gradientStops, [])).toBe('below-minimum');
    expect(checkEditRange(r.gradientStops, [{}])).toBeNull();
    expect(checkEditRange(r.gradientStops, 'x')).toBe('format');
  });

  it('describes ranges for messages', () => {
    expect(describeEditRange(r.lineHeight)).toBe('number in [0.9, 3] multiplier');
    expect(describeEditRange(r.shadowBlur)).toBe('number in [0, ∞] px');
  });
});

describe('schema validity rules stay looser than edit limits', () => {
  const validate = new Ajv({ allErrors: true, strict: false }).compile(
    generateSchema('SerializedScene'),
  );
  const theme = {
    backgroundColor: '#fff',
    themeColors: ['#000'],
    fontColor: '#333',
    fontName: 'Arial',
  };
  const scene = (elements: unknown[]) => ({
    id: 'scene',
    stageId: 'stage',
    type: 'slide',
    title: 't',
    order: 0,
    content: {
      type: 'slide',
      canvas: {
        id: 'slide',
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme,
        elements,
        background: { type: 'solid', color: '#fff' },
      },
    },
  });
  const text = (patch: Record<string, unknown> = {}) => ({
    id: 't1',
    type: 'text',
    left: 0,
    top: 0,
    width: 100,
    height: 40,
    rotate: 0,
    content: '<p>x</p>',
    defaultFontName: 'Arial',
    defaultColor: '#333',
    ...patch,
  });
  const shape = (patch: Record<string, unknown> = {}) => ({
    id: 's1',
    type: 'shape',
    left: 0,
    top: 0,
    width: 100,
    height: 100,
    rotate: 0,
    viewBox: [200, 200],
    path: 'M0 0Z',
    fixedRatio: false,
    fill: '#000',
    ...patch,
  });
  const line = (patch: Record<string, unknown> = {}) => ({
    id: 'l1',
    type: 'line',
    left: 0,
    top: 0,
    width: 2,
    start: [0, 0],
    end: [10, 0],
    style: 'solid',
    color: '#000',
    points: ['', ''],
    ...patch,
  });
  const ok = (el: unknown) =>
    expect(validate(scene([el])), JSON.stringify(validate.errors)).toBe(true);
  const bad = (el: unknown) => expect(validate(scene([el]))).toBe(false);

  it('baseline fixtures are valid', () => {
    ok(text());
    ok(shape());
    ok(line());
  });

  it('accepts stored values that edit limits would reject', () => {
    // Narrower than the text resize minimum, zero-size imports, legacy rotations,
    // line heights under the edit minimum: valid documents, not editable values.
    ok(text({ width: 39 }));
    ok(text({ width: 0, height: 0 }));
    ok(shape({ width: 0, height: 0 }));
    ok(text({ rotate: 270 }));
    ok(text({ lineHeight: 0.5 }));
    ok(text({ opacity: 0 }));
    ok(text({ opacity: 1 }));
    ok(shape({ outline: { width: 120 } }));
  });

  it('rejects values that are meaningless in any document', () => {
    bad(text({ opacity: 1.1 }));
    bad(text({ opacity: -0.1 }));
    bad(text({ width: -1 }));
    bad(shape({ height: -1 }));
    bad(text({ lineHeight: 0 }));
    bad(line({ width: 0 }));
    bad(shape({ outline: { width: -1 } }));
    bad(shape({ shadow: { h: 0, v: 0, blur: -1, color: '#000' } }));
    bad(shape({ gradient: { type: 'linear', colors: [], rotate: 0 } }));
    bad(shape({ gradient: { type: 'linear', colors: [{ pos: 101, color: '#000' }], rotate: 0 } }));
    bad(shape({ opacity: 2 }));
  });

  it('accepts valid gradients and image radii', () => {
    ok(shape({ gradient: { type: 'linear', colors: [{ pos: 0, color: '#000' }], rotate: 720 } }));
  });
});

describe('edit ranges match the schema', () => {
  type Node = {
    $ref?: string;
    properties?: Record<string, Node>;
    items?: Node;
  };
  const definitions = (generateSchema('SerializedScene') as { definitions: Record<string, Node> })
    .definitions;
  const deref = (node: Node | undefined): Node | undefined =>
    node?.$ref ? definitions[node.$ref.replace('#/definitions/', '')] : node;
  const resolve = (root: Node, path: string): Node | undefined =>
    path
      .split('/')
      .reduce<
        Node | undefined
      >((node, segment) => deref(segment === '*' ? deref(node)?.items : deref(node)?.properties?.[segment]), root);
  const elementDefinitions = {
    text: 'PPTTextElement',
    image: 'PPTImageElement',
    shape: 'PPTShapeElement',
    line: 'PPTLineElement',
    chart: 'PPTChartElement',
    table: 'PPTTableElement',
    latex: 'PPTLatexElement',
    video: 'PPTVideoElement',
    audio: 'PPTAudioElement',
    code: 'PPTCodeElement',
  } as const;

  it.each(Object.entries(elementDefinitions))(
    'every %s edit range names a field of %s',
    (type, definition) => {
      const root = definitions[definition];
      expect(root).toBeDefined();
      for (const vertical of [false, true]) {
        for (const path of Object.keys(elementEditRanges(type, { automated: true, vertical }))) {
          expect(resolve(root, path), `${type}.${path}`).toBeDefined();
        }
      }
    },
  );
});

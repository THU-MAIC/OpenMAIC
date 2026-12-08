/**
 * Shared element edit rules: one source for the limits that interactive
 * editors and automated editors apply when they CHANGE an element.
 *
 * Three layers, kept apart on purpose:
 *
 * - Validity (what any stored element must satisfy, whatever produced it) lives
 *   in the JSON Schema via annotations on the slide types: non-negative sizes,
 *   opacity in [0, 1], gradient stop positions in [0, 100], and so on.
 * - Edit limits (this module) constrain only the values an edit writes: minimum
 *   resize sizes, line-height range, filter ranges. They are stricter than the
 *   schema and never apply to untouched stored values, so legacy documents keep
 *   opening, playing and accepting partial edits.
 * - Normalizers (this module) turn equivalent spellings into one canonical form,
 *   for example a 270 degree rotation into -90.
 *
 * Automated-edit safety limits (coordinate window, maximum size) are exported
 * separately as {@link AUTOMATED_EDIT_LIMITS}; interactive editors do not apply
 * them, because a person dragging an element off-canvas is intentional.
 *
 * Pure data and functions only; no runtime dependencies.
 */
import type { PPTElement } from './slides.js';
import type { PPTElementType } from './guards.js';

/** Inclusive numeric range. A missing bound means unbounded on that side. */
export interface EditRange {
  readonly minimum?: number;
  readonly maximum?: number;
  /** Human-readable unit, for messages and model-facing guidance. */
  readonly unit: string;
  /**
   * How the stored value is written:
   * - `number`: a JSON number.
   * - `unitless-numeric-string`: a string holding a plain number, without a unit
   *   suffix (image filters store `"120"`, never `"120%"`).
   * - `array-length`: the range applies to the length of an array.
   */
  readonly format: 'number' | 'unitless-numeric-string' | 'array-length';
}

const range = (
  minimum: number | undefined,
  maximum: number | undefined,
  unit: string,
  format: EditRange['format'] = 'number',
): EditRange => ({
  ...(minimum === undefined ? {} : { minimum }),
  ...(maximum === undefined ? {} : { maximum }),
  unit,
  format,
});

/**
 * Smallest width / height (canvas units) a resize may produce, per element
 * type. Interactive resize clamps to it; automated edits reject smaller values.
 * Stored documents may hold smaller sizes (for example a text box drawn by
 * dragging), which stay valid.
 */
export const ELEMENT_MIN_SIZE: Readonly<Partial<Record<PPTElementType, number>>> = Object.freeze({
  text: 40,
  image: 20,
  shape: 20,
  chart: 200,
  table: 30,
  video: 250,
  audio: 20,
  latex: 20,
});

/** Minimum resize size for element types missing from {@link ELEMENT_MIN_SIZE}. */
export const DEFAULT_ELEMENT_MIN_SIZE = 20;

/** Minimum resize size (canvas units) for an element type. */
export function elementMinSize(type: string): number {
  // Own keys only: `type` may be unvalidated input such as `constructor`.
  return Object.hasOwn(ELEMENT_MIN_SIZE, type)
    ? (ELEMENT_MIN_SIZE[type as PPTElementType] as number)
    : DEFAULT_ELEMENT_MIN_SIZE;
}

/** Edit limits for style values, keyed by the field they constrain. */
export const ELEMENT_EDIT_RANGES = Object.freeze({
  /** Line element `width`: stroke thickness. */
  lineStroke: range(1, 100, 'canvas units'),
  opacity: range(0, 1, 'ratio'),
  /** Top-level `lineHeight` of text elements and shape `text.lineHeight`. */
  lineHeight: range(0.9, 3, 'multiplier'),
  wordSpace: range(0, 100, 'px'),
  paragraphSpace: range(0, 100, 'px'),
  /** Image corner radius. */
  imageRadius: range(0, 500, 'px'),
  /** Top-level `fontSize` of code elements (not rich-text inline font sizes). */
  codeFontSize: range(8, 200, 'px'),
  outlineWidth: range(0, 100, 'canvas units'),
  shadowBlur: range(0, undefined, 'px'),
  gradientStops: range(1, 10, 'stops', 'array-length'),
  gradientStopPosition: range(0, 100, 'percent'),
});

/** Edit limits for image filter values, stored as unitless numeric strings. */
export const IMAGE_FILTER_EDIT_RANGES = Object.freeze({
  blur: range(0, 100, 'px', 'unitless-numeric-string'),
  brightness: range(0, 1000, 'percent', 'unitless-numeric-string'),
  contrast: range(0, 1000, 'percent', 'unitless-numeric-string'),
  grayscale: range(0, 100, 'percent', 'unitless-numeric-string'),
  saturate: range(0, 1000, 'percent', 'unitless-numeric-string'),
  'hue-rotate': range(-36000, 36000, 'degrees', 'unitless-numeric-string'),
  sepia: range(0, 100, 'percent', 'unitless-numeric-string'),
  invert: range(0, 100, 'percent', 'unitless-numeric-string'),
  opacity: range(0, 100, 'percent', 'unitless-numeric-string'),
} satisfies Record<string, EditRange>);

/**
 * Safety limits for AUTOMATED edits only (agents, scripts): they keep a model
 * from moving elements far off the canvas or inflating them. Interactive
 * editors must not apply them.
 */
export const AUTOMATED_EDIT_LIMITS = Object.freeze({
  /** `left` / `top` window, canvas units. */
  coordinate: range(-5000, 20000, 'canvas units'),
  /** Largest width / height an automated edit may write, canvas units. */
  maxSize: 20000,
});

export interface ElementEditRangeOptions {
  /** Include {@link AUTOMATED_EDIT_LIMITS}. Interactive editors leave this off. */
  automated?: boolean;
  /**
   * For text elements: whether the text is vertical. Decides which dimension
   * is auto-sized and therefore left out (see {@link autoSizedDimension}).
   */
  vertical?: boolean;
}

type StyleField =
  | 'opacity'
  | 'lineHeight'
  | 'wordSpace'
  | 'paragraphSpace'
  | 'outline/width'
  | 'shadow/blur';

/** The style fields each element type has in the schema; text spacing of shapes lives under `text/`. */
const STYLE_FIELDS: Readonly<Record<PPTElementType, readonly StyleField[]>> = Object.freeze({
  text: ['opacity', 'lineHeight', 'wordSpace', 'paragraphSpace', 'outline/width', 'shadow/blur'],
  image: ['outline/width', 'shadow/blur'],
  shape: ['opacity', 'lineHeight', 'wordSpace', 'paragraphSpace', 'outline/width', 'shadow/blur'],
  line: ['shadow/blur'],
  chart: ['outline/width'],
  table: ['outline/width'],
  latex: [],
  video: [],
  audio: [],
  code: [],
});

const STYLE_RANGES: Readonly<Record<StyleField, EditRange>> = Object.freeze({
  opacity: ELEMENT_EDIT_RANGES.opacity,
  lineHeight: ELEMENT_EDIT_RANGES.lineHeight,
  wordSpace: ELEMENT_EDIT_RANGES.wordSpace,
  paragraphSpace: ELEMENT_EDIT_RANGES.paragraphSpace,
  'outline/width': ELEMENT_EDIT_RANGES.outlineWidth,
  'shadow/blur': ELEMENT_EDIT_RANGES.shadowBlur,
});

const TEXT_SPACING: ReadonlySet<StyleField> = new Set([
  'lineHeight',
  'wordSpace',
  'paragraphSpace',
]);

/**
 * Edit limits for one element type, keyed by JSON-pointer-style path relative
 * to the element (`opacity`, `outline/width`, `gradient/colors/*\/pos`; `*`
 * matches an array index). Only fields the type has in the schema are listed.
 * The auto-sized dimension of a text element (height, or width when
 * `options.vertical`) is left out because it is not editable at all: see
 * {@link autoSizedDimension}. An unknown type gets only the geometry limits.
 */
export function elementEditRanges(
  type: string,
  options: ElementEditRangeOptions = {},
): Readonly<Record<string, EditRange>> {
  const automated = options.automated === true;
  const sizeRange = range(
    elementMinSize(type),
    automated ? AUTOMATED_EDIT_LIMITS.maxSize : undefined,
    'canvas units',
  );
  const r = ELEMENT_EDIT_RANGES;
  const out: Record<string, EditRange> = automated
    ? { left: AUTOMATED_EDIT_LIMITS.coordinate, top: AUTOMATED_EDIT_LIMITS.coordinate }
    : {};
  if (type === 'line') {
    out.width = r.lineStroke;
  } else {
    const autoSized =
      type === 'text' ? autoSizedDimension({ type, vertical: options.vertical }) : null;
    if (autoSized !== 'width') out.width = sizeRange;
    if (autoSized !== 'height') out.height = sizeRange;
  }
  if (!Object.hasOwn(STYLE_FIELDS, type)) return out;
  const known = type as PPTElementType;
  for (const field of STYLE_FIELDS[known]) {
    const key = known === 'shape' && TEXT_SPACING.has(field) ? 'text/' + field : field;
    out[key] = STYLE_RANGES[field];
  }
  if (known === 'image') {
    out.radius = r.imageRadius;
    for (const [key, filterRange] of Object.entries(IMAGE_FILTER_EDIT_RANGES))
      out['filters/' + key] = filterRange;
  }
  if (known === 'code') out.fontSize = r.codeFontSize;
  if (known === 'shape') {
    out['gradient/colors'] = r.gradientStops;
    out['gradient/colors/*/pos'] = r.gradientStopPosition;
  }
  return out;
}

/**
 * The dimension that follows the content and cannot be edited directly: the
 * height of horizontal text, the width of vertical text. `null` for every
 * other element.
 */
export function autoSizedDimension(
  element: Pick<PPTElement, 'type'> & { vertical?: boolean },
): 'width' | 'height' | null {
  if (element.type !== 'text') return null;
  return element.vertical ? 'width' : 'height';
}

const UNITLESS_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

/** Why a value fails an {@link EditRange}; `null` when it passes. */
export type EditRangeViolation = 'format' | 'below-minimum' | 'above-maximum';

/**
 * Check one value against an edit range. Non-finite numbers, wrong JSON types
 * and unit suffixes (`"120%"` for a unitless field) fail as `format`.
 */
export function checkEditRange(rule: EditRange, value: unknown): EditRangeViolation | null {
  let numeric: number;
  if (rule.format === 'array-length') {
    if (!Array.isArray(value)) return 'format';
    numeric = value.length;
  } else if (rule.format === 'unitless-numeric-string') {
    if (typeof value !== 'string' || value.length > 40 || !UNITLESS_NUMBER.test(value))
      return 'format';
    numeric = Number(value);
  } else {
    if (typeof value !== 'number') return 'format';
    numeric = value;
  }
  if (!Number.isFinite(numeric)) return 'format';
  if (rule.minimum !== undefined && numeric < rule.minimum) return 'below-minimum';
  if (rule.maximum !== undefined && numeric > rule.maximum) return 'above-maximum';
  return null;
}

/** `{ min, max }` text for messages, e.g. `[0.9, 3] multiplier`. */
export function describeEditRange(rule: EditRange): string {
  const what =
    rule.format === 'unitless-numeric-string'
      ? 'unitless numeric string'
      : rule.format === 'array-length'
        ? 'array length'
        : 'number';
  return `${what} in [${rule.minimum ?? '-∞'}, ${rule.maximum ?? '∞'}] ${rule.unit}`;
}

function assertFinite(degrees: number, name: string): void {
  if (typeof degrees !== 'number' || !Number.isFinite(degrees))
    throw new RangeError(`${name}: expected a finite number of degrees, got ${String(degrees)}`);
}

/**
 * Canonical element rotation in (-180, 180] degrees; -180 becomes 180.
 * Every finite angle maps to the visually identical canonical angle.
 * Throws `RangeError` for non-finite input.
 */
export function normalizeRotation(degrees: number): number {
  assertFinite(degrees, 'normalizeRotation');
  let r = degrees % 360;
  if (r > 180) r -= 360;
  if (r <= -180) r += 360;
  return r === 0 ? 0 : r; // fold -0
}

/** Canonical linear-gradient angle in [0, 360) degrees. Throws `RangeError` for non-finite input. */
export function normalizeGradientRotation(degrees: number): number {
  assertFinite(degrees, 'normalizeGradientRotation');
  const r = ((degrees % 360) + 360) % 360;
  return r === 0 ? 0 : r;
}

/** Canonical `hue-rotate` filter angle in [0, 360) degrees. Throws `RangeError` for non-finite input. */
export function normalizeHueRotation(degrees: number): number {
  assertFinite(degrees, 'normalizeHueRotation');
  const r = ((degrees % 360) + 360) % 360;
  return r === 0 ? 0 : r;
}

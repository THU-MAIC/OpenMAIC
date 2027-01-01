import {
  safeKatexOptions,
  type ChartOptions,
  type ChartType,
  type Gradient,
  type ImageElementFilters,
  type ImportedChartStyle,
  type PPTAudioElement,
  type PPTChartElement,
  type PPTElement,
  type PPTElementLink,
  type PPTImageElement,
  type PPTLatexElement,
  type PPTLineElement,
  type PPTShapeElement,
  type PPTTableElement,
  type PPTTextElement,
  type PPTVideoElement,
  type ShapeTextAlign,
  type Slide,
  type SlideBackground,
  type SlideTheme,
  type TableCell,
  type TableCellStyle,
} from '@openmaic/dsl';
import katex from 'katex';
import { nanoid } from 'nanoid';
import type { BaseElement, ChartItem, Element, Shape, parse as parsePptxDefault } from 'pptxtojson';
import { SHAPE_PATH_FORMULAS, normalizeOoxmlShapeKeypoints } from '../openmaic/configs/shapes';
import { getSvgPathRange } from '../openmaic/utils/svgPathParser';
import { isVideoCodecSupported, parseVideoCodec } from '../openmaic/utils/videoCodec';
import { isLinePreset } from '../shapes/linePresets';
import { isPlaceholderDataUrl } from '../utils/mediaWebConvert';
import type { ImportContext, TransformResult } from './types';

type ParsedPptxJson = Awaited<ReturnType<typeof parsePptxDefault>>;
type ParsedSlideFill = ParsedPptxJson['slides'][number]['fill'];

interface ScaledBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface OriginFrame {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface AutoFitHint {
  type?: string;
  fontScale?: number;
}

interface RawImageFilters {
  brightness?: number;
  contrast?: number;
  saturation?: number;
  opacity?: number;
}

interface RawGradientFill {
  path: string;
  rot: number;
  colors: Array<{ pos: string; color: string }>;
}

interface RawBorderSpec {
  borderColor: string;
  borderWidth: number;
  borderType: string;
}

interface SlideBuildEnv {
  ctx: ImportContext;
  ratio: number;
  viewportWidth: number;
  viewportHeight: number;
  slideIndex: number;
  theme: SlideTheme;
  scheduleUpload: (task: () => Promise<unknown>) => void;
}

const MAX_CONCURRENT_UPLOADS = 6;
const DEFAULT_RECT_VIEWBOX: [number, number] = [200, 200];
const DEFAULT_RECT_PATH = 'M 0 0 L 200 0 L 200 200 L 0 200 Z';
const UNSUPPORTED_VIDEO_ICON_SIZE = 120;
const DEG_TO_RAD = Math.PI / 180;

const VERTICAL_ALIGN_TO_SHAPE: Record<string, ShapeTextAlign> = {
  up: 'top',
  mid: 'middle',
  down: 'bottom',
};

const IMAGE_CLIP_SHAPES = new Set([
  'roundRect',
  'ellipse',
  'triangle',
  'rhombus',
  'pentagon',
  'hexagon',
  'heptagon',
  'octagon',
  'parallelogram',
  'trapezoid',
]);

const TAB_COLUMN_CSS_PROPERTIES = [
  'display',
  'width',
  'min-width',
  'text-indent',
  'text-align',
  'white-space',
] as const;

const PT_LENGTH_RE = /(font-size:\s*)?([\d.]+)pt\b/g;
const SVG_MOVE_SPLIT_RE = /(?=M)/g;
const SVG_MOVE_COORD_RE = /M\s*([\d.eE+-]+)\s*[,\s]\s*([\d.eE+-]+)/;
const SVG_NUMBER_RE = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
const SVG_CUBIC_SEGMENT_RE = /[Cc]([\d.,\s-]+)/g;
const SLIDE_HREF_RE = /^#slide-(\d+)$/;
const SLIDE_LINK_TAG_RE = /<a href="#slide-(\d+)"/g;

function scalePtLengthsToPx(html: string, ratio: number, fontScale = 1): string {
  return html.replace(PT_LENGTH_RE, (_match, fontSizePrefix, rawValue) => {
    // Only font-size declarations inherit normAutofit scaling; frame insets
    // and paragraph indents stay on the slide's base pt-to-px ratio.
    const factor = fontSizePrefix ? fontScale : 1;
    const px = (parseFloat(rawValue) * ratio * factor).toFixed(1);
    return `${fontSizePrefix || ''}${px}px`;
  });
}

function createAsyncPool(limit: number) {
  let running = 0;
  const pending: Array<() => void> = [];

  const pump = () => {
    while (running < limit && pending.length > 0) {
      const start = pending.shift();
      if (!start) break;
      running += 1;
      start();
    }
  };

  return <T>(work: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      pending.push(() => {
        work()
          .then(resolve, reject)
          .finally(() => {
            running -= 1;
            pump();
          });
      });
      pump();
    });
}

function emitImportWarning(
  ctx: ImportContext,
  warning: { code: string; slideIndex: number; message: string },
): void {
  if (!ctx.onWarning) return;
  try {
    ctx.onWarning(warning);
  } catch (err) {
    console.error('[@openmaic/importer] onWarning sink threw (ignored):', err);
  }
}

function reportUnconvertibleMedia(
  ctx: ImportContext,
  slideIndex: number,
  subject: string,
  src: string | undefined,
): void {
  if (!isPlaceholderDataUrl(src)) return;
  emitImportWarning(ctx, {
    code: 'media-unconvertible',
    slideIndex,
    message: `${subject} uses a media format that cannot be converted (WMF / vector EMF); it stays a blank placeholder`,
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeTableCellText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br/>')
    .replace(/ /g, '&nbsp;');
}

function buildGradientSpec(raw: RawGradientFill, rotateOffset = 0): Gradient {
  return {
    type: raw.path === 'line' ? 'linear' : 'radial',
    colors: raw.colors.map((stop) => ({
      ...stop,
      pos: parseInt(stop.pos, 10),
    })),
    rotate: raw.rot + rotateOffset,
  };
}

function buildOutlineSpec(
  borderWidth: number | undefined,
  borderColor: string,
  borderType: 'solid' | 'dashed' | 'dotted',
  ratio: number,
) {
  if (!borderWidth || borderWidth <= 0) return undefined;
  return {
    color: borderColor,
    width: +(borderWidth * ratio).toFixed(2),
    style: borderType,
  };
}

function buildShadowSpec(
  shadow: { h: number; v: number; blur: number; color: string } | undefined,
  ratio: number,
) {
  if (!shadow) return undefined;
  return {
    h: shadow.h * ratio,
    v: shadow.v * ratio,
    blur: shadow.blur * ratio,
    color: shadow.color,
  };
}

function isQuarterTurn(rotate: number | undefined): boolean {
  const normalized = (((rotate || 0) % 360) + 360) % 360;
  return Math.abs(normalized - 90) < 0.01 || Math.abs(normalized - 270) < 0.01;
}

function shouldKeepRotatedTextBounds(
  content: string,
  rotate: number | undefined,
  autoFit: AutoFitHint | undefined,
): boolean {
  return (
    autoFit?.type === 'shape' && isQuarterTurn(rotate) && /white-space:\s*nowrap/.test(content)
  );
}

/** Rotate a line's local endpoints about its midpoint and re-normalize to a (0,0) box. */
function rotateLineSegment(
  start: [number, number],
  end: [number, number],
  angleDeg: number,
): { start: [number, number]; end: [number, number]; offset: [number, number] } {
  const rad = angleDeg * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = (start[0] + end[0]) / 2;
  const cy = (start[1] + end[1]) / 2;

  const rot = (pt: [number, number]): [number, number] => {
    const dx = pt[0] - cx;
    const dy = pt[1] - cy;
    return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
  };

  const nextStart = rot(start);
  const nextEnd = rot(end);

  const prevMinX = Math.min(start[0], end[0]);
  const prevMinY = Math.min(start[1], end[1]);
  const nextMinX = Math.min(nextStart[0], nextEnd[0]);
  const nextMinY = Math.min(nextStart[1], nextEnd[1]);

  return {
    start: [nextStart[0] - nextMinX, nextStart[1] - nextMinY],
    end: [nextEnd[0] - nextMinX, nextEnd[1] - nextMinY],
    offset: [nextMinX - prevMinX, nextMinY - prevMinY],
  };
}

/**
 * Extract single-segment cubic Bezier control points from a curved connector's
 * SVG path, scaled from source pt units into canvas coordinates and mirrored
 * according to flip flags.
 */
function extractCubicControlPoints(
  path: string,
  width: number,
  height: number,
  flipH: boolean,
  flipV: boolean,
  ratio: number,
): [[number, number], [number, number]] | null {
  const segments = [...path.matchAll(SVG_CUBIC_SEGMENT_RE)];
  if (segments.length === 0) return null;

  const toNumbers = (raw: string) =>
    raw
      .trim()
      .split(/[\s,]+/)
      .map(Number);

  const first = toNumbers(segments[0][1]);
  const last = toNumbers(segments[segments.length - 1][1]);
  if (first.length < 2 || last.length < 6) return null;

  const c1: [number, number] = [first[0] * ratio, first[1] * ratio];
  const c2: [number, number] = [last[2] * ratio, last[3] * ratio];

  if (flipH) {
    c1[0] = width - c1[0];
    c2[0] = width - c2[0];
  }
  if (flipV) {
    c1[1] = height - c1[1];
    c2[1] = height - c2[1];
  }
  return [c1, c2];
}

/**
 * Inspect connector SVG subpaths to determine whether head and/or tail arrow
 * geometry is present. Handles straight, quadratic, cubic, and open-arrow paths.
 */
function detectConnectorArrows(path: string): [boolean, boolean] {
  const subpaths = path.split(SVG_MOVE_SPLIT_RE).filter(Boolean);
  if (subpaths.length < 2) return [false, false];

  const mainStart = SVG_MOVE_COORD_RE.exec(subpaths[0]);
  if (!mainStart) return [false, false];

  const mainCoords = subpaths[0].match(SVG_NUMBER_RE);
  if (!mainCoords || mainCoords.length < 4) return [false, false];

  const startX = Number(mainStart[1]);
  const startY = Number(mainStart[2]);
  const endX = Number(mainCoords[mainCoords.length - 2]);
  const endY = Number(mainCoords[mainCoords.length - 1]);

  let hasHead = false;
  let hasTail = false;

  for (let i = 1; i < subpaths.length; i++) {
    const sub = subpaths[i];
    const lineCount = (sub.match(/L/g) || []).length;
    if (!sub.includes('Z') && lineCount < 2) continue;

    const anchor = SVG_MOVE_COORD_RE.exec(sub);
    if (!anchor) continue;

    const ax = Number(anchor[1]);
    const ay = Number(anchor[2]);
    if (Math.hypot(ax - startX, ay - startY) <= Math.hypot(ax - endX, ay - endY)) {
      hasHead = true;
    } else {
      hasTail = true;
    }
  }

  return [hasHead, hasTail];
}

function convertLineElement(el: Shape, box: ScaledBox, ratio: number): PPTLineElement {
  const start: [number, number] = [el.isFlipH ? box.width : 0, el.isFlipV ? box.height : 0];
  const end: [number, number] = [el.isFlipH ? 0 : box.width, el.isFlipV ? 0 : box.height];

  const rawPath = (el as { path?: string }).path;
  const [headArrow, tailArrow] = rawPath ? detectConnectorArrows(rawPath) : [false, false];

  const line: PPTLineElement = {
    type: 'line',
    id: nanoid(10),
    width: +((el.borderWidth || 1) * ratio).toFixed(2),
    left: box.left,
    top: box.top,
    start,
    end,
    style: el.borderType,
    color: el.borderColor,
    points: [headArrow ? 'arrow' : '', tailArrow ? 'arrow' : ''],
  };

  if (el.rotate) {
    const rotated = rotateLineSegment(line.start, line.end, el.rotate);
    line.start = rotated.start;
    line.end = rotated.end;
    line.left += rotated.offset[0];
    line.top += rotated.offset[1];
  }

  const midX = Math.abs(line.start[0] - line.end[0]) / 2;
  const midY = Math.abs(line.start[1] - line.end[1]) / 2;

  if (/bentConnector/.test(el.shapType)) {
    line.broken2 = [midX, midY];
  }

  if (/curvedConnector/.test(el.shapType)) {
    const extracted = rawPath
      ? extractCubicControlPoints(rawPath, box.width, box.height, !!el.isFlipH, !!el.isFlipV, ratio)
      : null;
    line.cubic = extracted ?? [
      [midX, midY],
      [midX, midY],
    ];
  }

  return line;
}

function mirrorGroupChildren(elements: BaseElement[], axis: 'x' | 'y'): BaseElement[] {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const child of elements) {
    if (child.left < minX) minX = child.left;
    if (child.left + child.width > maxX) maxX = child.left + child.width;
    if (child.top < minY) minY = child.top;
    if (child.top + child.height > maxY) maxY = child.top + child.height;
  }

  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;

  return elements.map((child) => ({
    ...child,
    left: axis === 'y' ? 2 * midX - child.left - child.width : child.left,
    top: axis === 'x' ? 2 * midY - child.top - child.height : child.top,
  }));
}

function rotatePointInGroup(
  groupLeft: number,
  groupTop: number,
  groupWidth: number,
  groupHeight: number,
  localX: number,
  localY: number,
  angleDeg: number,
): { x: number; y: number } {
  const rad = angleDeg * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const relX = localX - groupWidth / 2;
  const relY = localY - groupHeight / 2;

  return {
    x: groupLeft + groupWidth / 2 + relX * cos + relY * sin,
    y: groupTop + groupHeight / 2 - relX * sin + relY * cos,
  };
}

function buildSlideBackground(
  fill: ParsedSlideFill,
  env: Pick<SlideBuildEnv, 'ctx' | 'slideIndex' | 'scheduleUpload'>,
): SlideBackground {
  if (fill.type === 'image') {
    const background: SlideBackground = {
      type: 'image',
      image: {
        src: fill.value.picBase64,
        size: 'cover',
      },
    };
    reportUnconvertibleMedia(
      env.ctx,
      env.slideIndex,
      'Slide background image',
      fill.value.picBase64,
    );

    if (fill.value.picBase64?.startsWith('data:')) {
      const imageRef = background.image!;
      env.scheduleUpload(() =>
        env.ctx
          .uploadBase64Image(fill.value.picBase64, `background_${Date.now()}.png`, 'a2m')
          .then((url) => {
            imageRef.src = url;
          })
          .catch((error) => {
            console.error('[@openmaic/importer] background image upload failed:', error);
          }),
      );
    }
    return background;
  }

  if (fill.type === 'gradient') {
    return {
      type: 'gradient',
      gradient: buildGradientSpec(fill.value, 90),
    };
  }

  return {
    type: 'solid',
    color: (fill.value as string) || '#fff',
  };
}

function convertTextElement(
  el: Extract<Element, { type: 'text' }>,
  box: ScaledBox,
  env: SlideBuildEnv,
): PPTTextElement | PPTShapeElement {
  const { ratio, theme, viewportWidth, viewportHeight, ctx, slideIndex } = env;
  const autoFit = (el as { autoFit?: AutoFitHint }).autoFit;
  const outline = buildOutlineSpec(el.borderWidth, el.borderColor, el.borderType, ratio);
  const shadow = buildShadowSpec(el.shadow, ratio);

  // Text frames with normAutofit or non-solid fills (gradient/image) are
  // promoted to rectangular shapes so fill coverage and scaling match PPTX.
  if (autoFit?.type === 'text') {
    const scaledRatio = (ratio * (autoFit.fontScale || 100)) / 100;
    const shapeEl: PPTShapeElement = {
      type: 'shape',
      id: nanoid(10),
      width: box.width,
      height: box.height,
      left: box.left,
      top: box.top,
      rotate: el.rotate,
      viewBox: DEFAULT_RECT_VIEWBOX,
      path: DEFAULT_RECT_PATH,
      fill: el.fill?.type === 'color' ? el.fill.value : '',
      gradient: el.fill?.type === 'gradient' ? buildGradientSpec(el.fill.value) : undefined,
      fixedRatio: false,
      text: {
        content: scalePtLengthsToPx(el.content, scaledRatio),
        defaultFontName: theme.fontName,
        defaultColor: theme.fontColor,
        align: VERTICAL_ALIGN_TO_SHAPE[el.vAlign] || 'middle',
      },
    };
    if (outline) shapeEl.outline = outline;
    if (shadow) shapeEl.shadow = shadow;
    return shapeEl;
  }

  if (el.fill?.type === 'gradient' || el.fill?.type === 'image') {
    const gradient = el.fill.type === 'gradient' ? buildGradientSpec(el.fill.value) : undefined;
    let pattern: string | undefined;
    if (el.fill.type === 'image') {
      pattern = el.fill.value.picBase64;
      reportUnconvertibleMedia(ctx, slideIndex, 'A text frame image fill', pattern);
    }

    const shapeEl: PPTShapeElement = {
      type: 'shape',
      id: nanoid(10),
      width: box.width,
      height: box.height,
      left: box.left,
      top: box.top,
      rotate: el.rotate,
      viewBox: DEFAULT_RECT_VIEWBOX,
      path: DEFAULT_RECT_PATH,
      fill: '',
      gradient,
      pattern,
      fixedRatio: false,
      text: {
        content: scalePtLengthsToPx(el.content, ratio),
        defaultFontName: theme.fontName,
        defaultColor: theme.fontColor,
        align: VERTICAL_ALIGN_TO_SHAPE[el.vAlign] || 'middle',
      },
    };
    if (outline) shapeEl.outline = outline;
    if (shadow) shapeEl.shadow = shadow;
    return shapeEl;
  }

  const keepFullBounds = shouldKeepRotatedTextBounds(el.content, el.rotate, autoFit);
  const clampedWidth = keepFullBounds ? box.width : Math.min(box.width, viewportWidth - box.left);
  const clampedHeight = keepFullBounds
    ? box.height
    : Math.min(box.height, viewportHeight - box.top);

  const textEl: PPTTextElement = {
    type: 'text',
    id: nanoid(10),
    width: clampedWidth,
    height: clampedHeight,
    left: box.left,
    top: box.top,
    rotate: el.rotate,
    defaultFontName: theme.fontName,
    defaultColor: theme.fontColor,
    content: scalePtLengthsToPx(el.content, ratio),
    fill: el.fill?.type === 'color' ? el.fill.value : '',
    vertical: el.isVertical,
    vAlign: VERTICAL_ALIGN_TO_SHAPE[el.vAlign],
  };
  if (outline) textEl.outline = outline;
  if (shadow) textEl.shadow = shadow;
  return textEl;
}

function buildImageFilters(raw: RawImageFilters | undefined): ImageElementFilters | undefined {
  if (!raw) return undefined;
  // Emit contrast before brightness so washout presets (bright+, contrast-)
  // compress contrast first and then lift toward white instead of clamping to grey.
  const filters: ImageElementFilters = {};
  if (raw.contrast != null) filters.contrast = `${((1 + raw.contrast) * 100).toFixed(0)}`;
  if (raw.brightness != null) filters.brightness = `${((1 + raw.brightness) * 100).toFixed(0)}`;
  if (raw.saturation != null) filters.saturate = `${((1 + raw.saturation) * 100).toFixed(0)}`;
  if (raw.opacity != null) filters.opacity = `${(raw.opacity * 100).toFixed(0)}`;
  return Object.keys(filters).length > 0 ? filters : undefined;
}

function convertImageElement(
  el: Extract<Element, { type: 'image' }>,
  box: ScaledBox,
  env: SlideBuildEnv,
): PPTImageElement {
  const { ctx, ratio, slideIndex, scheduleUpload } = env;
  reportUnconvertibleMedia(ctx, slideIndex, 'An image element', el.src);

  const imageEl: PPTImageElement = {
    type: 'image',
    id: nanoid(10),
    src: el.src,
    width: box.width,
    height: box.height,
    left: box.left,
    top: box.top,
    fixedRatio: true,
    rotate: el.rotate,
    flipH: el.isFlipH,
    flipV: el.isFlipV,
  };

  const filters = buildImageFilters((el as { filters?: RawImageFilters }).filters);
  if (filters) imageEl.filters = filters;

  if (el.borderWidth) {
    imageEl.outline = {
      color: el.borderColor,
      width: +(el.borderWidth * ratio).toFixed(2),
      style: el.borderType,
    };
  }

  const clipShape = el.geom && IMAGE_CLIP_SHAPES.has(el.geom) ? el.geom : undefined;
  if (el.rect) {
    imageEl.clip = {
      shape: clipShape ?? 'rect',
      range: [
        [el.rect.l || 0, el.rect.t || 0],
        [100 - (el.rect.r || 0), 100 - (el.rect.b || 0)],
      ],
    };
  } else if (clipShape) {
    imageEl.clip = {
      shape: clipShape,
      range: [
        [0, 0],
        [100, 100],
      ],
    };
  }

  const softEdgePx = (el as { softEdge?: number }).softEdge;
  if (softEdgePx && softEdgePx > 0) imageEl.softEdge = softEdgePx;

  if (el.src?.startsWith('data:')) {
    scheduleUpload(() =>
      ctx
        .uploadBase64Image(el.src, `image_${Date.now()}.png`, 'a2m')
        .then((url) => {
          imageEl.src = url;
        })
        .catch((error) => {
          console.error('[@openmaic/importer] image element upload failed:', error);
        }),
    );
  }

  return imageEl;
}

function convertMathElement(
  el: Extract<Element, { type: 'math' }>,
  box: ScaledBox,
  env: SlideBuildEnv,
): PPTLatexElement | PPTTextElement | PPTImageElement {
  const { ctx, slideIndex, theme, scheduleUpload } = env;

  if (el.latex) {
    try {
      const html = katex.renderToString(
        el.latex,
        safeKatexOptions({
          throwOnError: true,
          displayMode: true,
        }),
      );
      const latexEl: PPTLatexElement = {
        type: 'latex',
        id: nanoid(10),
        latex: el.latex,
        html,
        path: '',
        color: (el as { color?: string }).color ?? theme.fontColor ?? '#000000',
        strokeWidth: 2,
        viewBox: [box.width, box.height],
        width: box.width,
        height: box.height,
        left: box.left,
        top: box.top,
        fixedRatio: true,
        rotate: 0,
      };
      if ((el as { degraded?: boolean }).degraded) {
        emitImportWarning(ctx, {
          code: 'formula-degraded',
          slideIndex,
          message:
            'A formula was converted from its OLE equation but some constructs were approximated (e.g. pile/matrix flattened); review the rendered formula',
        });
      }
      return latexEl;
    } catch (error) {
      console.warn('[@openmaic/importer] KaTeX failed to render formula; falling back:', error);
    }
  }

  const fallbackIsPlaceholder = isPlaceholderDataUrl(el.picBase64);
  emitImportWarning(ctx, {
    code: 'formula-fallback-image',
    slideIndex,
    message: fallbackIsPlaceholder
      ? el.text
        ? 'A formula could not be converted to LaTeX and its fallback picture is unconvertible (WMF); kept its plain text instead'
        : 'A formula could not be converted to LaTeX and its fallback picture is unconvertible (WMF); it stays a blank placeholder'
      : 'A formula could not be converted to LaTeX; the original fallback picture is used',
  });

  if (fallbackIsPlaceholder && el.text) {
    return {
      type: 'text',
      id: nanoid(10),
      width: box.width,
      height: box.height,
      left: box.left,
      top: box.top,
      rotate: 0,
      defaultFontName: theme.fontName,
      defaultColor: theme.fontColor,
      content: `<div><p style="line-height: 1; white-space: nowrap;">${escapeHtml(el.text)}</p></div>`,
      fill: '',
    };
  }

  const fallbackImg: PPTImageElement = {
    type: 'image',
    id: nanoid(10),
    src: el.picBase64,
    width: box.width,
    height: box.height,
    left: box.left,
    top: box.top,
    fixedRatio: true,
    rotate: 0,
  };

  if (el.picBase64?.startsWith('data:')) {
    scheduleUpload(() =>
      ctx
        .uploadBase64Image(el.picBase64, `math_${Date.now()}.png`, 'a2m')
        .then((url) => {
          fallbackImg.src = url;
        })
        .catch((error) => {
          console.error('[@openmaic/importer] math fallback image upload failed:', error);
        }),
    );
  }

  return fallbackImg;
}

function convertAudioElement(
  el: Extract<Element, { type: 'audio' }>,
  box: ScaledBox,
  env: SlideBuildEnv,
): PPTAudioElement {
  const { ctx, theme, scheduleUpload } = env;
  const audioEl: PPTAudioElement = {
    type: 'audio',
    id: nanoid(10),
    src: el.blob || '',
    width: box.width,
    height: box.height,
    left: box.left,
    top: box.top,
    rotate: 0,
    fixedRatio: false,
    color: theme.themeColors[0],
    loop: false,
    autoplay: false,
  };

  if (el.blob?.startsWith('blob:')) {
    const blobUrl = el.blob;
    scheduleUpload(() =>
      fetch(blobUrl)
        .then((response) => response.blob())
        .then((blob) => ctx.uploadBlobMedia(blob, `audio_${Date.now()}.mp3`, 'a2m/audio'))
        .then((url) => {
          audioEl.src = url;
          audioEl.ext = 'mp3';
        })
        .catch((error) => {
          console.error('[@openmaic/importer] audio upload failed:', error);
        }),
    );
  } else if (!el.blob) {
    console.warn('[@openmaic/importer] audio element has an empty blob URL');
  } else {
    console.warn('[@openmaic/importer] audio element has an unsupported media URL:', el.blob);
  }

  return audioEl;
}

function convertVideoElement(
  el: Extract<Element, { type: 'video' }>,
  box: ScaledBox,
  env: SlideBuildEnv,
): PPTVideoElement {
  const { ctx, slideIndex, scheduleUpload } = env;
  const videoEl: PPTVideoElement & { codecError?: boolean } = {
    type: 'video',
    id: nanoid(10),
    src: el.blob || '',
    width: box.width,
    height: box.height,
    left: box.left,
    top: box.top,
    rotate: 0,
    autoplay: false,
    poster: el.src || '',
  };

  reportUnconvertibleMedia(ctx, slideIndex, 'A video poster', el.src);

  if (el.src?.startsWith('data:image/')) {
    const posterData = el.src;
    const ext =
      posterData
        .match(/^data:image\/([^;,]+)/)?.[1]
        .replace('jpeg', 'jpg')
        .replace('svg+xml', 'svg') || 'png';

    scheduleUpload(() =>
      ctx
        .uploadBase64Image(posterData, `poster_${videoEl.id}.${ext}`, 'a2m')
        .then((url) => {
          videoEl.poster = url;
        })
        .catch((error) => {
          console.error('[@openmaic/importer] video poster upload failed:', error);
        }),
    );
  }

  if (el.blob?.startsWith('blob:')) {
    const blobUrl = el.blob;
    scheduleUpload(() =>
      (async () => {
        try {
          const probeResp = await fetch(blobUrl);
          const buffer = await probeResp.arrayBuffer();
          const codec = await parseVideoCodec(buffer);
          if (!isVideoCodecSupported(codec)) {
            console.warn('[@openmaic/importer] unsupported video codec:', codec?.videoCodec);
            const origW = videoEl.width;
            const origH = videoEl.height;
            videoEl.codecError = true;
            videoEl.src = '';
            videoEl.width = UNSUPPORTED_VIDEO_ICON_SIZE;
            videoEl.height = UNSUPPORTED_VIDEO_ICON_SIZE;
            videoEl.left += (origW - UNSUPPORTED_VIDEO_ICON_SIZE) / 2;
            videoEl.top += (origH - UNSUPPORTED_VIDEO_ICON_SIZE) / 2;
            return null;
          }
        } catch (err) {
          console.warn('[@openmaic/importer] failed to inspect video codec:', err);
        }

        const response = await fetch(blobUrl);
        const blob = await response.blob();
        return ctx.uploadBlobMedia(blob, `video_${Date.now()}.mp4`, 'a2m/video');
      })()
        .then((url) => {
          if (url) {
            videoEl.src = url;
            videoEl.ext = 'mp4';
          }
        })
        .catch((error) => {
          console.error('[@openmaic/importer] video upload failed:', error);
        }),
    );
  }

  return videoEl;
}

function convertShapeElement(
  el: Shape,
  box: ScaledBox,
  origin: OriginFrame,
  env: SlideBuildEnv,
): PPTLineElement | PPTShapeElement | null {
  const { ctx, ratio, slideIndex, theme, scheduleUpload } = env;

  // lineInv keeps its inverse SVG path rather than line-endpoint conversion.
  if (isLinePreset(el.shapType) && el.shapType.toLowerCase() !== 'lineinv') {
    return convertLineElement(el, box, ratio);
  }

  const catalogShape = ctx.shapeList.find((item) => item.pptxShapeType === el.shapType);
  const gradient = el.fill?.type === 'gradient' ? buildGradientSpec(el.fill.value) : undefined;
  let pattern: string | undefined;
  let opacity = 1;
  if (el.fill?.type === 'image') {
    pattern = el.fill.value.picBase64;
    opacity = el.fill.value.opacity;
    reportUnconvertibleMedia(ctx, slideIndex, 'A shape image fill', pattern);
  }

  const autoFit = (el as { autoFit?: AutoFitHint }).autoFit;
  const fontScale = autoFit?.type === 'text' ? (autoFit.fontScale ?? 100) / 100 : 1;

  const shapeEl: PPTShapeElement = {
    type: 'shape',
    id: nanoid(10),
    width: box.width,
    height: box.height,
    left: box.left,
    top: box.top,
    viewBox: DEFAULT_RECT_VIEWBOX,
    path: DEFAULT_RECT_PATH,
    fill: el.fill?.type === 'color' ? el.fill.value : '',
    gradient,
    pattern,
    opacity,
    fixedRatio: false,
    rotate: el.rotate,
    text: {
      content: scalePtLengthsToPx(el.content, ratio, fontScale),
      defaultFontName: theme.fontName,
      defaultColor: theme.fontColor,
      align: VERTICAL_ALIGN_TO_SHAPE[el.vAlign] || 'middle',
    },
    flipH: el.isFlipH,
    flipV: el.isFlipV,
  };

  const outline = buildOutlineSpec(el.borderWidth, el.borderColor, el.borderType, ratio);
  if (outline) shapeEl.outline = outline;

  const shadow = buildShadowSpec(el.shadow, ratio);
  if (shadow) shapeEl.shadow = shadow;

  const hasValidEvaluatedPath = Boolean(el.path && !el.path.includes('NaN'));

  if (catalogShape) {
    shapeEl.path = catalogShape.path;
    shapeEl.viewBox = catalogShape.viewBox;

    if (catalogShape.pathFormula) {
      const formulaDef = SHAPE_PATH_FORMULAS[catalogShape.pathFormula];
      if (hasValidEvaluatedPath && el.path) {
        // Keep the evaluated OOXML path in its original PT coordinate frame.
        shapeEl.path = el.path;
        shapeEl.viewBox = [origin.width, origin.height];

        const rawAdjustments: Record<string, number> = {};
        if (el.keypoints) {
          for (const [key, value] of Object.entries(el.keypoints)) {
            if (Number.isFinite(value)) {
              rawAdjustments[key] = value * 100_000;
            }
          }
        }
        const normalizedKeypoints = normalizeOoxmlShapeKeypoints(
          catalogShape.pathFormula,
          rawAdjustments,
          origin.width,
          origin.height,
        );
        if (normalizedKeypoints) {
          shapeEl.pathFormula = catalogShape.pathFormula;
          shapeEl.keypoints = normalizedKeypoints;
        }
      } else {
        shapeEl.pathFormula = catalogShape.pathFormula;
        shapeEl.viewBox = [box.width, box.height];
        if (formulaDef.editable && formulaDef.defaultValue) {
          const defaults = [...formulaDef.defaultValue];
          shapeEl.path = formulaDef.formula(box.width, box.height, defaults);
          shapeEl.keypoints = defaults;
        } else {
          shapeEl.path = formulaDef.formula(box.width, box.height);
        }
      }
    }
  } else if (hasValidEvaluatedPath && el.path) {
    shapeEl.path = el.path;
    shapeEl.viewBox = [origin.width, origin.height];
  }

  if (el.shapType === 'custom' && el.path) {
    if (el.path.includes('NaN')) {
      if (shapeEl.width === 0) shapeEl.width = 0.1;
      if (shapeEl.height === 0) shapeEl.height = 0.1;
      shapeEl.path = el.path.replace(/NaN/g, '0');
    } else {
      shapeEl.special = true;
      shapeEl.path = el.path;
    }
    const { maxX, maxY } = getSvgPathRange(shapeEl.path);
    shapeEl.viewBox = [maxX || origin.width, maxY || origin.height];
  }

  if (!shapeEl.path) return null;

  if (pattern?.startsWith('data:')) {
    const patternData = pattern;
    scheduleUpload(() =>
      ctx
        .uploadBase64Image(patternData, `pattern_${Date.now()}.png`, 'a2m')
        .then((url) => {
          shapeEl.pattern = url;
        })
        .catch((error) => {
          console.error('[@openmaic/importer] shape pattern image upload failed:', error);
        }),
    );
  }

  return shapeEl;
}

function serializeTableRunStyle(el: HTMLElement, ratio: number): string {
  const declarations: string[] = [];
  if (el.style.fontSize) {
    declarations.push(`font-size:${scalePtLengthsToPx(el.style.fontSize, ratio)}`);
  }
  if (el.style.fontFamily) declarations.push(`font-family:${el.style.fontFamily}`);
  if (el.style.color) declarations.push(`color:${el.style.color}`);
  const weight = el.style.fontWeight;
  if (weight === 'bold' || (weight && parseInt(weight, 10) >= 600)) {
    declarations.push('font-weight:bold');
  }
  if (el.style.fontStyle === 'italic') declarations.push('font-style:italic');
  if (el.style.textDecoration && el.style.textDecoration !== 'none') {
    declarations.push(`text-decoration:${el.style.textDecoration}`);
  }
  return declarations.join(';').replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function serializeTableInlineNodes(node: Node, ratio: number): string {
  let html = '';
  node.childNodes.forEach((child) => {
    if (child.nodeType === 3) {
      html += escapeTableCellText(child.textContent || '');
      return;
    }

    const element = child as HTMLElement;
    if (element.tagName === 'BR') {
      html += '<br/>';
      return;
    }

    if (element.tagName === 'SPAN' && element.classList.contains('katex')) {
      const latex = element.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
      if (latex) {
        try {
          html += katex.renderToString(latex, safeKatexOptions({ throwOnError: true }));
        } catch {
          html += escapeTableCellText(latex);
        }
        return;
      }
    }

    if (element.tagName === 'SPAN') {
      const inner = serializeTableInlineNodes(element, ratio);
      if (element.dataset.pptxHangingPunctuation === 'true') {
        html += `<span data-pptx-hanging-punctuation="true" style="display:inline-block;width:0.5em">${inner}</span>`;
        return;
      }
      if (element.dataset.pptxTabColumn === 'true') {
        const colStyle = document.createElement('span').style;
        for (const prop of TAB_COLUMN_CSS_PROPERTIES) {
          const val = element.style.getPropertyValue(prop);
          if (val) colStyle.setProperty(prop, scalePtLengthsToPx(val, ratio));
        }
        html += `<span data-pptx-tab-column="true" style="${colStyle.cssText}">${inner}</span>`;
        return;
      }
      const runCss = serializeTableRunStyle(element, ratio);
      html += runCss ? `<span style="${runCss}">${inner}</span>` : inner;
      return;
    }

    html += serializeTableInlineNodes(element, ratio);
  });
  return html;
}

function serializeTableParagraph(paragraph: HTMLElement, ratio: number): string {
  if (!paragraph.style.fontSize) {
    const sizedSpan = Array.from(paragraph.querySelectorAll<HTMLSpanElement>('span')).find(
      (span) => span.style.fontSize && !span.closest('.katex'),
    );
    if (sizedSpan) paragraph.style.fontSize = sizedSpan.style.fontSize;
  }
  const scaledCss = scalePtLengthsToPx(paragraph.getAttribute('style') || '', ratio);
  const styleAttr = scaledCss
    ? ` style="${scaledCss.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`
    : '';
  return `<p${styleAttr}>${serializeTableInlineNodes(paragraph, ratio) || '&nbsp;'}</p>`;
}

function convertCellBorderSide(border: RawBorderSpec | undefined, ratio: number) {
  if (!border || border.borderWidth <= 0) return undefined;
  return {
    width: +(border.borderWidth * ratio).toFixed(2),
    style: (border.borderType || 'solid') as 'solid' | 'dashed' | 'dotted',
    color: border.borderColor || '#000',
  };
}

function convertTableElement(
  el: Extract<Element, { type: 'table' }>,
  box: ScaledBox,
  env: SlideBuildEnv,
): PPTTableElement {
  const { ratio, theme } = env;
  const baseStyle: TableCellStyle = {
    fontname: theme.fontName,
    color: theme.fontColor,
  };

  const rows: TableCell[][] = [];
  for (let rowIndex = 0; rowIndex < el.data.length; rowIndex++) {
    const rowCells: TableCell[] = [];
    for (let colIndex = 0; colIndex < el.data[rowIndex].length; colIndex++) {
      const cellData = el.data[rowIndex][colIndex];
      const mergeFlags = cellData as { hMerge?: boolean; vMerge?: boolean };
      // Skip OOXML merge continuation placeholders; the top-left origin cell
      // already declares colspan/rowspan for the merged region.
      if (mergeFlags.hMerge || mergeFlags.vMerge) continue;

      const scratch = document.createElement('div');
      scratch.innerHTML = cellData.text;
      const paragraphs = Array.from(scratch.querySelectorAll('p'));
      const rawAlign = paragraphs[0]?.style.textAlign || 'left';
      const padding = (
        (scratch.firstElementChild as HTMLElement | null)?.style?.padding || ''
      ).trim();

      const firstRun = scratch.querySelector<HTMLSpanElement>(
        'span:not([data-pptx-tab-column="true"])',
      );
      const fontsize = firstRun?.style.fontSize
        ? `${(parseFloat(firstRun.style.fontSize) * ratio).toFixed(1)}px`
        : '';
      const fontname = firstRun?.style.fontFamily || '';
      const color = firstRun?.style.color || cellData.fontColor;

      const text =
        paragraphs.length > 0
          ? paragraphs.map((p) => serializeTableParagraph(p, ratio)).join('')
          : escapeTableCellText(scratch.innerText);

      const rawVAlign = (cellData as { vAlign?: 'up' | 'mid' | 'down' }).vAlign;
      const vAlign = rawVAlign ? VERTICAL_ALIGN_TO_SHAPE[rawVAlign] : undefined;

      const borders = {
        top: convertCellBorderSide(cellData.borders?.top, ratio),
        bottom: convertCellBorderSide(cellData.borders?.bottom, ratio),
        left: convertCellBorderSide(cellData.borders?.left, ratio),
        right: convertCellBorderSide(cellData.borders?.right, ratio),
      };
      const hasAnyBorder = Boolean(borders.top || borders.bottom || borders.left || borders.right);

      rowCells.push({
        id: nanoid(10),
        colspan: cellData.colSpan || 1,
        rowspan: cellData.rowSpan || 1,
        text,
        vAlign,
        padding: padding || undefined,
        borders: hasAnyBorder ? borders : undefined,
        style: {
          ...baseStyle,
          align:
            rawAlign === 'left' || rawAlign === 'right' || rawAlign === 'center'
              ? rawAlign
              : 'left',
          fontsize,
          fontname,
          color,
          bold: cellData.fontBold,
          backcolor: cellData.fillColor,
        },
      });
    }
    rows.push(rowCells);
  }

  const totalColWidth = el.colWidths.reduce((sum, w) => sum + w, 0);
  const colWidths = el.colWidths.map((w) => w / totalColWidth);

  const originCell = el.data[0][0];
  const fallbackBorder =
    originCell.borders.top ||
    originCell.borders.bottom ||
    el.borders.top ||
    el.borders.bottom ||
    originCell.borders.left ||
    originCell.borders.right ||
    el.borders.left ||
    el.borders.right;

  const borderWidthPt = fallbackBorder?.borderWidth || 0;
  const outlineWidth = borderWidthPt > 0 ? +(borderWidthPt * ratio).toFixed(2) : 0;

  const rowCount = rows.length;
  const rawHeightsPt = el.rowHeights ?? [];
  const totalRawHeightPt = rawHeightsPt.reduce((sum, h) => sum + h, 0);
  let rowHeights: number[] | undefined;
  if (rowCount > 0) {
    rowHeights =
      totalRawHeightPt <= 0
        ? new Array(rowCount).fill(box.height / rowCount)
        : rawHeightsPt.map((h) => h * ratio);
  }

  return {
    type: 'table',
    id: nanoid(10),
    width: box.width,
    height: box.height,
    left: box.left,
    top: box.top,
    colWidths,
    rotate: 0,
    data: rows,
    outline: {
      width: outlineWidth,
      style: fallbackBorder?.borderType || 'solid',
      color: fallbackBorder?.borderColor || '#eeece1',
    },
    cellMinHeight: rowHeights?.[0] || 36,
    rowHeights,
  };
}

function resolveChartTypeAndOptions(el: Extract<Element, { type: 'chart' }>): {
  chartType: ChartType;
  options: ChartOptions;
} {
  const options: ChartOptions = {};
  const isStacked =
    'grouping' in el && (el.grouping === 'stacked' || el.grouping === 'percentStacked');

  let chartType: ChartType = 'bar';
  switch (el.chartType) {
    case 'barChart':
    case 'bar3DChart':
      chartType = el.barDir === 'bar' ? 'column' : 'bar';
      if (isStacked) options.stack = true;
      break;
    case 'lineChart':
    case 'line3DChart':
      chartType = 'line';
      if (isStacked) options.stack = true;
      break;
    case 'areaChart':
    case 'area3DChart':
      chartType = 'area';
      if (isStacked) options.stack = true;
      break;
    case 'scatterChart':
    case 'bubbleChart':
      chartType = 'scatter';
      break;
    case 'pieChart':
    case 'pie3DChart':
      chartType = 'pie';
      break;
    case 'radarChart':
      chartType = 'radar';
      break;
    case 'doughnutChart':
      chartType = 'ring';
      break;
    default:
      break;
  }

  if (options.stack && 'grouping' in el && el.grouping === 'percentStacked') {
    options.percentStack = true;
  }

  return { chartType, options };
}

function scaleImportedChartStyle(
  style: ImportedChartStyle | undefined,
  ratio: number,
): ImportedChartStyle | undefined {
  if (!style) return undefined;
  return {
    ...style,
    categoryAxis: style.categoryAxis
      ? {
          ...style.categoryAxis,
          labelFontSize:
            style.categoryAxis.labelFontSize === undefined
              ? undefined
              : style.categoryAxis.labelFontSize * ratio,
        }
      : undefined,
    valueAxis: style.valueAxis
      ? {
          ...style.valueAxis,
          labelFontSize:
            style.valueAxis.labelFontSize === undefined
              ? undefined
              : style.valueAxis.labelFontSize * ratio,
        }
      : undefined,
  };
}

function convertChartElement(
  el: Extract<Element, { type: 'chart' }>,
  box: ScaledBox,
  env: SlideBuildEnv,
): PPTChartElement {
  const { ratio, theme } = env;
  let labels: string[];
  let legends: string[];
  let series: number[][];

  if (el.chartType === 'scatterChart' || el.chartType === 'bubbleChart') {
    labels = el.data[0].map((_val, idx) => `Point ${idx + 1}`);
    legends = ['X', 'Y'];
    series = el.data;
  } else {
    const items = el.data as ChartItem[];
    labels = Object.values(items[0].xlabels);
    legends = items.map((item) => item.key);
    series = items.map((item) => item.values.map((point) => point.y));
  }

  const { chartType, options } = resolveChartTypeAndOptions(el);
  const importedStyle = (el as typeof el & { importedStyle?: ImportedChartStyle }).importedStyle;

  return {
    type: 'chart',
    id: nanoid(10),
    chartType,
    importedStyle: scaleImportedChartStyle(importedStyle, ratio),
    width: box.width,
    height: box.height,
    left: box.left,
    top: box.top,
    rotate: 0,
    themeColors: el.colors.length ? el.colors : theme.themeColors,
    textColor: theme.fontColor,
    data: { labels, legends, series },
    options,
  };
}

function resolveElementLink(
  href: string | undefined,
  slideIds: readonly string[],
): PPTElementLink | undefined {
  if (!href) return undefined;
  const slideMatch = SLIDE_HREF_RE.exec(href);
  if (!slideMatch) return { type: 'web', target: href };
  const targetId = slideIds[Number(slideMatch[1]) - 1];
  return targetId ? { type: 'slide', target: targetId } : undefined;
}

function rewriteSlideLinksInHtml(html: string, slideIds: readonly string[]): string {
  return html.replace(SLIDE_LINK_TAG_RE, (fullTag, pageNum) => {
    const slideId = slideIds[Number(pageNum) - 1];
    return slideId ? `<a href="#slide-${slideId}"` : fullTag;
  });
}

function rewriteAllSlideLinks(elements: PPTElement[], slideIds: readonly string[]): void {
  for (const element of elements) {
    if (element.type === 'text') {
      element.content = rewriteSlideLinksInHtml(element.content, slideIds);
    } else if (element.type === 'shape' && element.text) {
      element.text.content = rewriteSlideLinksInHtml(element.text.content, slideIds);
    } else if (element.type === 'table') {
      for (const row of element.data) {
        for (const cell of row) {
          cell.text = rewriteSlideLinksInHtml(cell.text, slideIds);
        }
      }
    }
  }
}

export async function transformParsedToSlides(
  json: ParsedPptxJson,
  ctx: ImportContext,
): Promise<TransformResult> {
  const { ratio, theme, viewportWidth } = ctx;
  const slideViewportRatio = json.size.width > 0 ? json.size.height / json.size.width : 0.5625;
  const viewportHeight = viewportWidth * (json.size.height / json.size.width);

  const slideTheme: SlideTheme = {
    backgroundColor: theme.backgroundColor,
    themeColors: (json as { themeColors?: string[] }).themeColors ?? theme.themeColors,
    fontColor: theme.fontColor,
    fontName: theme.fontName,
    outline: theme.outline,
    shadow: theme.shadow,
  };

  // Pre-allocate slide IDs so forward and backward slide hyperlinks resolve cleanly.
  const slideIds = json.slides.map(() => nanoid(10));
  const limitUpload = createAsyncPool(MAX_CONCURRENT_UPLOADS);
  const uploadTasks: Promise<unknown>[] = [];
  const scheduleUpload = (work: () => Promise<unknown>) => {
    uploadTasks.push(limitUpload(work));
  };

  const slides: Slide[] = [];

  for (const [slideIndex, parsedSlide] of json.slides.entries()) {
    const env: SlideBuildEnv = {
      ctx,
      ratio,
      viewportWidth,
      viewportHeight,
      slideIndex,
      theme: slideTheme,
      scheduleUpload,
    };

    const slide: Slide = {
      id: slideIds[slideIndex],
      viewportSize: viewportWidth,
      viewportRatio: slideViewportRatio,
      theme: slideTheme,
      elements: [],
      background: buildSlideBackground(parsedSlide.fill, env),
      script: parsedSlide.note || '',
    };

    const appendElements = async (sourceElements: Element[]): Promise<void> => {
      const ordered = [...sourceElements].sort((a, b) => a.order - b.order);

      for (const el of ordered) {
        const startIdx = slide.elements.length;
        const origin: OriginFrame = {
          left: el.left,
          top: el.top,
          width: el.width || 1,
          height: el.height || 1,
        };
        const box: ScaledBox = {
          left: el.left * ratio,
          top: el.top * ratio,
          width: el.width * ratio,
          height: el.height * ratio,
        };

        switch (el.type) {
          case 'text':
            slide.elements.push(convertTextElement(el, box, env));
            break;
          case 'image':
            slide.elements.push(convertImageElement(el, box, env));
            break;
          case 'math':
            slide.elements.push(convertMathElement(el, box, env));
            break;
          case 'audio':
            slide.elements.push(convertAudioElement(el, box, env));
            break;
          case 'video':
            slide.elements.push(convertVideoElement(el, box, env));
            break;
          case 'shape': {
            const converted = convertShapeElement(el, box, origin, env);
            if (converted) slide.elements.push(converted);
            break;
          }
          case 'table':
            slide.elements.push(convertTableElement(el, box, env));
            break;
          case 'chart':
            slide.elements.push(convertChartElement(el, box, env));
            break;
          case 'group': {
            let children: BaseElement[] = el.elements.map((child) => {
              let left = child.left + origin.left;
              let top = child.top + origin.top;
              if (el.rotate) {
                const rotated = rotatePointInGroup(
                  origin.left,
                  origin.top,
                  origin.width,
                  origin.height,
                  child.left,
                  child.top,
                  el.rotate,
                );
                left = rotated.x;
                top = rotated.y;
              }
              const flattened = { ...child, left, top };
              if (el.isFlipH && 'isFlipH' in flattened) flattened.isFlipH = true;
              if (el.isFlipV && 'isFlipV' in flattened) flattened.isFlipV = true;
              return flattened;
            });
            if (el.isFlipH) children = mirrorGroupChildren(children, 'y');
            if (el.isFlipV) children = mirrorGroupChildren(children, 'x');
            await appendElements(children as Element[]);
            break;
          }
          case 'diagram': {
            const shifted = el.elements.map((child) => ({
              ...child,
              left: child.left + origin.left,
              top: child.top + origin.top,
            }));
            await appendElements(shifted as Element[]);
            break;
          }
          default:
            break;
        }

        const link = resolveElementLink((el as { link?: string }).link, slideIds);
        if (link) {
          for (let i = startIdx; i < slide.elements.length; i++) {
            slide.elements[i].link = link;
          }
        }
      }
    };

    // Layout elements render below slide-level elements per OOXML z-order.
    await appendElements(parsedSlide.layoutElements);
    await appendElements(parsedSlide.elements);
    rewriteAllSlideLinks(slide.elements, slideIds);
    slides.push(slide);
  }

  return { slides, uploadTasks };
}

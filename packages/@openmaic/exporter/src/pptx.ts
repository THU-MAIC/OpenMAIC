import type pptxgen from 'pptxgenjs';
import tinycolor from 'tinycolor2';
import {
  validateShapeGeometry,
  RENDER_PATH_LIMITS,
  shapeToTextFallback,
  getElementRange,
  getLineElementPath,
  getTableSubThemeColor,
} from '@openmaic/geometry';
import {
  enumerateAssetManifest,
  slideMediaSlotDescriptors,
  isConcreteMediaAddress,
  type Slide,
  type GradientColor,
  type PPTElementOutline,
  type PPTElementShadow,
  type PPTElementLink,
  type PPTTextElement,
  type PPTImageElement,
  type PPTShapeElement,
  type PPTLineElement,
  type PPTChartElement,
  type PPTTableElement,
  type PPTLatexElement,
  type PPTVideoElement,
  type PPTAudioElement,
} from '@openmaic/dsl';
import { type AST, toAST } from './html-parser/index.js';
import { type SvgPoints, toPoints, getSvgPathRange } from './svg-path-parser.js';
import {
  chartSeriesName,
  decodeHtmlEntities,
  inlineMathSource,
  proseToPlainText,
} from './pptx-rich-text.js';
import { toDataUri } from './inline-assets-shared.js';
import { qrPngDataUrl } from './qr-png.js';
import { placeholderStyleFor, renderScenePlaceholder } from './pptx-placeholder.js';
import { pptxSlideNumbers, slidesOnlyDeck } from './pptx-deck.js';
import type { PptxAssetKind, PptxExportOptions } from './pptx-types.js';

export type * from './pptx-types.js';
export { slidesOnlyDeck, pptxSlideNumbers, truncate, truncateToWidth } from './pptx-deck.js';
export { collectSpeechText } from './narration.js';
export { qrPngDataUrl, qrMatrix, QR_QUIET_ZONE } from './qr-png.js';
export { latexToOmml } from './latex-to-omml.js';
export * from './svg-path-parser.js';
export { inlineMathSource, proseToPlainText, decodeHtmlEntities } from './pptx-rich-text.js';

const DEFAULT_FONT_SIZE_PX = 16;
const DEFAULT_FONT_FAMILY = 'Microsoft YaHei';
const BLOCK_HTML_TAGS = new Set(['div', 'li', 'p']);
const CHART_PALETTE_SIZE = 10;

const DASH_STYLES: Readonly<Record<string, 'solid' | 'dash' | 'sysDot'>> = {
  solid: 'solid',
  dashed: 'dash',
  dotted: 'sysDot',
};

const IMAGE_MIME_BY_EXT = new Map<string, string>([
  ['bmp', 'image/bmp'],
  ['gif', 'image/gif'],
  ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'],
  ['png', 'image/png'],
  ['svg', 'image/svg+xml'],
  ['tif', 'image/tiff'],
  ['tiff', 'image/tiff'],
  ['webp', 'image/webp'],
]);

const MEDIA_EXT_BY_MIME = new Map<string, string>([
  ['audio/aac', 'aac'],
  ['audio/m4a', 'm4a'],
  ['audio/mp4', 'm4a'],
  ['audio/mpeg', 'mp3'],
  ['audio/ogg', 'ogg'],
  ['audio/wav', 'wav'],
  ['audio/webm', 'webm'],
  ['audio/x-wav', 'wav'],
  ['video/mp4', 'mp4'],
  ['video/ogg', 'ogv'],
  ['video/quicktime', 'mov'],
  ['video/webm', 'webm'],
]);

interface ParsedColor {
  hex: string;
  alpha: number;
}

type CustomGeometryPoint =
  | { x: number; y: number; moveTo?: boolean }
  | {
      x: number;
      y: number;
      curve: {
        type: 'arc';
        hR: number;
        wR: number;
        stAng: number;
        swAng: number;
      };
    }
  | {
      x: number;
      y: number;
      curve: { type: 'quadratic'; x1: number; y1: number };
    }
  | {
      x: number;
      y: number;
      curve: { type: 'cubic'; x1: number; y1: number; x2: number; y2: number };
    }
  | { close: true };

interface ExportContext {
  viewportSize: number;
  viewportRatio: number;
  pxToInches: (px: number) => number;
  pxToPoints: (px: number) => number;
  slideNumbers: ReadonlyMap<string, number>;
  resolveSource: (
    ref: string | undefined,
    kind: PptxAssetKind,
    video?: PPTVideoElement,
  ) => Promise<string | undefined>;
  readAssetData: (ref: string) => Promise<string | undefined>;
  loadAssetData: (
    ref: string | undefined,
    kind: PptxAssetKind,
    video?: PPTVideoElement,
  ) => Promise<string | undefined>;
  captureVideoPoster?: PptxExportOptions['captureVideoPoster'];
  onWarning?: PptxExportOptions['onWarning'];
}

// ── Color & Geometry Primitives ──

function parseColor(raw: string): ParsedColor {
  if (!raw) return { hex: '#000000', alpha: 0 };
  const parsed = tinycolor(raw);
  const alpha = parsed.getAlpha();
  const hex = alpha === 0 ? '#ffffff' : parsed.setAlpha(1).toHexString();
  return { hex, alpha };
}

function toTransparency(alpha: number): number {
  return (1 - alpha) * 100;
}

function blendGradientEndpoints(stops: readonly GradientColor[]): ParsedColor {
  const first = stops[0].color;
  const last = stops[stops.length - 1].color;
  return parseColor(tinycolor.mix(first, last).toHexString());
}

function resolveHyperlink(
  link: PPTElementLink,
  slideNumbers: ReadonlyMap<string, number>,
): pptxgen.HyperlinkProps | null {
  if (link.type === 'web') return { url: link.target };
  if (link.type === 'slide') {
    const targetSlide = slideNumbers.get(link.target);
    if (targetSlide !== undefined) return { slide: targetSlide };
  }
  return null;
}

function buildShadowProps(shadow: PPTElementShadow, ctx: ExportContext): pptxgen.ShadowProps {
  const parsed = parseColor(shadow.color);
  const { h, v } = shadow;

  let offsetPx: number;
  let angle: number;

  if (h === 0 && v === 0) {
    offsetPx = 4;
    angle = 45;
  } else if (h === 0) {
    offsetPx = Math.abs(v);
    angle = v > 0 ? 90 : 270;
  } else if (v === 0) {
    offsetPx = Math.abs(h);
    angle = h > 0 ? 1 : 180;
  } else {
    offsetPx = Math.max(Math.abs(h), Math.abs(v));
    if (h > 0 && v > 0) angle = 45;
    else if (h > 0 && v < 0) angle = 315;
    else if (h < 0 && v > 0) angle = 135;
    else angle = 225;
  }

  return {
    type: 'outer',
    color: parsed.hex.replace(/^#/, ''),
    opacity: parsed.alpha,
    // Both blur and offset are specified in points by pptxgenjs.
    blur: ctx.pxToPoints(shadow.blur),
    offset: ctx.pxToPoints(offsetPx),
    angle,
  };
}

function buildOutlineProps(outline: PPTElementOutline, ctx: ExportContext): pptxgen.ShapeLineProps {
  const parsed = parseColor(outline.color || '#000000');
  return {
    color: parsed.hex,
    transparency: toTransparency(parsed.alpha),
    width: ctx.pxToPoints(outline.width || 1),
    dashType: (outline.style && DASH_STYLES[outline.style]) || 'solid',
  };
}

function scalePathPoints(
  points: SvgPoints,
  ctx: ExportContext,
  scale = { x: 1, y: 1 },
  origin = { x: 0, y: 0 },
): CustomGeometryPoint[] {
  const mapX = (value: number) => ctx.pxToInches(value - origin.x) * scale.x;
  const mapY = (value: number) => ctx.pxToInches(value - origin.y) * scale.y;

  return points.map((pt): CustomGeometryPoint => {
    if (pt.close) return { close: true };
    if (pt.type === 'M') {
      return { x: mapX(pt.x), y: mapY(pt.y), moveTo: true };
    }
    if (pt.curve?.type === 'cubic') {
      return {
        x: mapX(pt.x),
        y: mapY(pt.y),
        curve: {
          type: 'cubic',
          x1: mapX(pt.curve.x1),
          y1: mapY(pt.curve.y1),
          x2: mapX(pt.curve.x2),
          y2: mapY(pt.curve.y2),
        },
      };
    }
    if (pt.curve?.type === 'quadratic') {
      return {
        x: mapX(pt.x),
        y: mapY(pt.y),
        curve: {
          type: 'quadratic',
          x1: mapX(pt.curve.x1),
          y1: mapY(pt.curve.y1),
        },
      };
    }
    return { x: mapX(pt.x), y: mapY(pt.y) };
  });
}

// ── Rich Text HTML → pptxgenjs Runs ──

function parseInlineStyleAttr(raw: string): Record<string, string> {
  const declarations: Record<string, string> = {};
  for (const part of decodeHtmlEntities(raw).split(';')) {
    const colon = part.indexOf(':');
    if (colon <= 0) continue;
    const key = part.slice(0, colon).trim();
    const value = part.slice(colon + 1).trim();
    if (key && value) declarations[key] = value;
  }
  return declarations;
}

function primaryFontFamily(cssValue: string): string {
  const quoted = cssValue.match(/^(['"])(.*?)\1/);
  if (quoted) return quoted[2];
  return cssValue.split(',')[0].trim();
}

function htmlToPptxRuns(html: string, ctx: ExportContext): pptxgen.TextProps[] {
  const ast = toAST(html);
  const runs: pptxgen.TextProps[] = [];
  let pendingBullet = false;
  let pendingIndent = 0;

  const visit = (nodes: AST[], inherited: Record<string, string>) => {
    for (const node of nodes) {
      const tag = 'tagName' in node ? node.tagName : undefined;

      if (tag && BLOCK_HTML_TAGS.has(tag) && runs.length > 0) {
        const previous = runs[runs.length - 1];
        previous.options = { ...previous.options, breakLine: true };
      }

      const styles = { ...inherited };
      if ('attributes' in node) {
        const styleAttr = node.attributes.find((attr) => attr.key === 'style');
        if (styleAttr?.value) {
          Object.assign(styles, parseInlineStyleAttr(styleAttr.value));
        }
      }

      if (tag) {
        if (tag === 'em') styles['font-style'] = 'italic';
        else if (tag === 'strong') styles['font-weight'] = 'bold';
        else if (tag === 'sup') styles['vertical-align'] = 'super';
        else if (tag === 'sub') styles['vertical-align'] = 'sub';
        else if (tag === 'ul' || tag === 'ol') styles['list-type'] = tag;
        else if (tag === 'li') pendingBullet = true;
        else if (tag === 'a' && 'attributes' in node) {
          const hrefAttr = node.attributes.find((attr) => attr.key === 'href');
          styles['href'] = hrefAttr?.value || '';
        } else if (tag === 'p' && 'attributes' in node) {
          const indentAttr = node.attributes.find((attr) => attr.key === 'data-indent');
          if (indentAttr?.value) pendingIndent = Number(indentAttr.value);
        }
      }

      if (tag === 'br') {
        runs.push({ text: '', options: { breakLine: true } });
        continue;
      }

      // Emit inline formulas as a single run holding their LaTeX source rather
      // than walking rendered KaTeX markup.
      const text =
        node.type === 'text'
          ? decodeHtmlEntities(node.content.replace(/\n/g, ''))
          : inlineMathSource(node);

      if (text !== null) {
        const runOptions: pptxgen.TextPropsOptions = {};

        if (styles['font-size']) {
          runOptions.fontSize = ctx.pxToPoints(parseInt(styles['font-size'], 10));
        }
        if (styles['color']) {
          runOptions.color = parseColor(styles['color']).hex;
        }
        if (styles['background-color']) {
          runOptions.highlight = parseColor(styles['background-color']).hex;
        }

        const decoration = [styles['text-decoration-line'], styles['text-decoration']]
          .filter(Boolean)
          .join(' ');
        if (decoration.includes('underline')) {
          runOptions.underline = { color: runOptions.color || '#000000', style: 'sng' };
        }
        if (decoration.includes('line-through')) {
          runOptions.strike = 'sngStrike';
        }

        if (styles['vertical-align'] === 'super') runOptions.superscript = true;
        else if (styles['vertical-align'] === 'sub') runOptions.subscript = true;

        if (styles['text-align']) runOptions.align = styles['text-align'] as pptxgen.HAlign;
        if (styles['font-weight']) runOptions.bold = styles['font-weight'] === 'bold';
        if (styles['font-style']) runOptions.italic = styles['font-style'] === 'italic';
        if (styles['font-family']) runOptions.fontFace = primaryFontFamily(styles['font-family']);

        if (styles['href']) {
          const href = styles['href'];
          const linkTarget: PPTElementLink = href.startsWith('#slide-')
            ? { type: 'slide', target: href.slice('#slide-'.length) }
            : { type: 'web', target: href };
          const hyperlink = resolveHyperlink(linkTarget, ctx.slideNumbers);
          if (hyperlink) runOptions.hyperlink = hyperlink;
        }

        if (pendingBullet && (styles['list-type'] === 'ol' || styles['list-type'] === 'ul')) {
          const bulletIndent = (runOptions.fontSize || DEFAULT_FONT_SIZE_PX) * 1.25;
          runOptions.bullet =
            styles['list-type'] === 'ol'
              ? { type: 'number', indent: bulletIndent }
              : { indent: bulletIndent };
          runOptions.paraSpaceBefore = 0.1;
          pendingBullet = false;
        }

        if (pendingIndent) {
          runOptions.indentLevel = pendingIndent;
          pendingIndent = 0;
        }

        runs.push({ text, options: runOptions });
      } else if ('children' in node) {
        visit(node.children, styles);
      }
    }
  };

  visit(ast, {});
  return runs;
}

// ── SVG & Media Helpers ──

function isSvgDataUri(url: string): boolean {
  return /^data:image\/svg\+xml[;,]/i.test(url);
}

function resolveAssetContentType(ref: string, declaredType: string): string {
  if (declaredType && declaredType !== 'application/octet-stream') return declaredType;
  const ext = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(ref)?.[1].toLowerCase();
  return (ext && IMAGE_MIME_BY_EXT.get(ext)) || 'application/octet-stream';
}

function escapeXmlAttr(value: string | number): string {
  return String(value).replace(/[&<"]/g, (ch) =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&quot;',
  );
}

function formatXmlAttrs(attrs: Record<string, string | number>): string {
  return Object.entries(attrs)
    .map(([name, value]) => `${name}="${escapeXmlAttr(value)}"`)
    .join(' ');
}

function buildSvgDataUri(
  svgAttrs: Record<string, string | number>,
  pathAttrs: Record<string, string | number>,
): string {
  const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" ${formatXmlAttrs(svgAttrs)}><path ${formatXmlAttrs(pathAttrs)}/></svg>`;
  return toDataUri(new TextEncoder().encode(svgMarkup), 'image/svg+xml');
}

// ── Slide Background & Element Exporters ──

async function applySlideBackground(
  pptxSlide: pptxgen.Slide,
  slide: Slide,
  ctx: ExportContext,
): Promise<void> {
  const bg = slide.background;
  if (!bg) return;

  if (bg.type === 'image' && bg.image) {
    const resolvedSrc = await ctx.loadAssetData(bg.image.src, 'background');
    if (!resolvedSrc) return;

    if (isSvgDataUri(resolvedSrc)) {
      pptxSlide.addImage({
        data: resolvedSrc,
        x: 0,
        y: 0,
        w: ctx.pxToInches(ctx.viewportSize),
        h: ctx.pxToInches(ctx.viewportSize * ctx.viewportRatio),
      });
      return;
    }

    // Supply a synthetic path carrying the image extension because pptxgenjs
    // inspects the path extension when embedding inline background bytes.
    const ext = /^data:image\/([a-z0-9]+)[;,]/i.exec(resolvedSrc)?.[1] ?? 'png';
    pptxSlide.background = { data: resolvedSrc, path: `preencoded.${ext}` };
    return;
  }

  if (bg.type === 'solid' && bg.color) {
    const parsed = parseColor(bg.color);
    pptxSlide.background = {
      color: parsed.hex,
      transparency: toTransparency(parsed.alpha),
    };
    return;
  }

  if (bg.type === 'gradient' && bg.gradient && bg.gradient.colors.length > 0) {
    const blended = blendGradientEndpoints(bg.gradient.colors);
    pptxSlide.background = {
      color: blended.hex,
      transparency: toTransparency(blended.alpha),
    };
  }
}

function exportTextElement(pptxSlide: pptxgen.Slide, el: PPTTextElement, ctx: ExportContext): void {
  const runs = htmlToPptxRuns(el.content, ctx);
  const textOpts: pptxgen.TextPropsOptions = {
    x: ctx.pxToInches(el.left),
    y: ctx.pxToInches(el.top),
    w: ctx.pxToInches(el.width),
    h: ctx.pxToInches(el.height),
    fontSize: ctx.pxToPoints(DEFAULT_FONT_SIZE_PX),
    fontFace: el.defaultFontName || DEFAULT_FONT_FAMILY,
    color: '#000000',
    valign: el.vAlign ?? 'top',
    margin: ctx.pxToPoints(10),
    paraSpaceBefore: ctx.pxToPoints(5),
    lineSpacingMultiple: 1.5 / 1.25,
    autoFit: true,
  };

  if (el.rotate) textOpts.rotate = el.rotate;
  if (el.wordSpace) textOpts.charSpacing = ctx.pxToPoints(el.wordSpace);
  if (el.lineHeight) textOpts.lineSpacingMultiple = el.lineHeight / 1.25;
  if (el.fill) {
    const parsed = parseColor(el.fill);
    const opacity = el.opacity ?? 1;
    textOpts.fill = {
      color: parsed.hex,
      transparency: toTransparency(parsed.alpha * opacity),
    };
  }
  if (el.defaultColor) textOpts.color = parseColor(el.defaultColor).hex;
  if (el.defaultFontName) textOpts.fontFace = el.defaultFontName;
  if (el.shadow) textOpts.shadow = buildShadowProps(el.shadow, ctx);
  if (el.outline?.width) textOpts.line = buildOutlineProps(el.outline, ctx);
  if (el.opacity !== undefined) textOpts.transparency = toTransparency(el.opacity);
  if (el.paragraphSpace !== undefined) textOpts.paraSpaceBefore = ctx.pxToPoints(el.paragraphSpace);
  if (el.vertical) textOpts.vert = 'eaVert';

  pptxSlide.addText(runs, textOpts);

  if (el.link) {
    const hyperlink = resolveHyperlink(el.link, ctx.slideNumbers);
    if (hyperlink) {
      // Rich-text boxes in pptxgenjs do not register a box-level hyperlink
      // relationship; a transparent hit-target shape makes the full box clickable.
      pptxSlide.addShape('rect' as pptxgen.ShapeType, {
        x: textOpts.x,
        y: textOpts.y,
        w: textOpts.w,
        h: textOpts.h,
        rotate: textOpts.rotate,
        fill: { color: '#ffffff', transparency: 100 },
        line: { color: '#ffffff', transparency: 100 },
        hyperlink,
      });
    }
  }
}

async function exportImageElement(
  pptxSlide: pptxgen.Slide,
  el: PPTImageElement,
  ctx: ExportContext,
): Promise<void> {
  const data = await ctx.loadAssetData(el.src, 'image');
  if (!data) return;

  const boxW = ctx.pxToInches(el.width);
  const boxH = ctx.pxToInches(el.height);
  const imgOpts: pptxgen.ImageProps = {
    data,
    x: ctx.pxToInches(el.left),
    y: ctx.pxToInches(el.top),
    w: boxW,
    h: boxH,
  };

  if (el.flipH) imgOpts.flipH = el.flipH;
  if (el.flipV) imgOpts.flipV = el.flipV;
  if (el.rotate) imgOpts.rotate = el.rotate;
  if (el.link) {
    const hyperlink = resolveHyperlink(el.link, ctx.slideNumbers);
    if (hyperlink) imgOpts.hyperlink = hyperlink;
  }
  if (el.filters?.opacity) {
    imgOpts.transparency = 100 - parseInt(el.filters.opacity, 10);
  }

  if (el.clip) {
    if (el.clip.shape === 'ellipse') imgOpts.rounding = true;

    const [[startX, startY], [endX, endY]] = el.clip.range;
    const spanX = (endX - startX) / 100;
    const spanY = (endY - startY) / 100;
    if (spanX > 0 && spanY > 0) {
      const fullW = boxW / spanX;
      const fullH = boxH / spanY;
      imgOpts.w = fullW;
      imgOpts.h = fullH;
      imgOpts.sizing = {
        type: 'crop',
        x: (startX / 100) * fullW,
        y: (startY / 100) * fullH,
        w: boxW,
        h: boxH,
      };
    }
  }

  pptxSlide.addImage(imgOpts);
}

async function exportShapeElement(
  pptxSlide: pptxgen.Slide,
  el: PPTShapeElement,
  ctx: ExportContext,
): Promise<void> {
  const x = ctx.pxToInches(el.left);
  const y = ctx.pxToInches(el.top);
  const w = ctx.pxToInches(el.width);
  const h = ctx.pxToInches(el.height);
  const hyperlink = el.link ? resolveHyperlink(el.link, ctx.slideNumbers) : null;

  if (el.special) {
    const svgUri = buildSvgDataUri(
      {
        viewBox: `0 0 ${el.viewBox[0]} ${el.viewBox[1]}`,
        width: el.width,
        height: el.height,
      },
      {
        d: el.path,
        fill: el.fill || 'none',
        ...(el.outline?.color
          ? { stroke: el.outline.color, 'stroke-width': el.outline.width || 1 }
          : {}),
      },
    );

    const imgOpts: pptxgen.ImageProps = { data: svgUri, x, y, w, h };
    if (el.rotate) imgOpts.rotate = el.rotate;
    if (el.flipH) imgOpts.flipH = el.flipH;
    if (el.flipV) imgOpts.flipV = el.flipV;
    if (hyperlink) imgOpts.hyperlink = hyperlink;
    pptxSlide.addImage(imgOpts);
  } else {
    const rawPoints = toPoints(el.path);
    if (rawPoints.length === 0) return;

    const points = scalePathPoints(rawPoints, ctx, {
      x: el.width / el.viewBox[0],
      y: el.height / el.viewBox[1],
    });

    let fillColor = parseColor(el.fill);
    if (el.gradient && el.gradient.colors.length > 0) {
      fillColor = blendGradientEndpoints(el.gradient.colors);
    }
    if (el.pattern) fillColor = parseColor('#00000000');

    const opacity = el.opacity ?? 1;
    const shapeOpts: pptxgen.ShapeProps = {
      x,
      y,
      w,
      h,
      fill: {
        color: fillColor.hex,
        transparency: toTransparency(fillColor.alpha * opacity),
      },
      points,
    };

    if (el.flipH) shapeOpts.flipH = el.flipH;
    if (el.flipV) shapeOpts.flipV = el.flipV;
    if (el.shadow) shapeOpts.shadow = buildShadowProps(el.shadow, ctx);
    if (el.outline?.width) shapeOpts.line = buildOutlineProps(el.outline, ctx);
    if (el.rotate) shapeOpts.rotate = el.rotate;
    if (hyperlink) shapeOpts.hyperlink = hyperlink;

    pptxSlide.addShape('custGeom' as pptxgen.ShapeType, shapeOpts);
  }

  if (el.text) {
    const runs = htmlToPptxRuns(el.text.content, ctx);
    const labelOpts: pptxgen.TextPropsOptions = {
      x,
      y,
      w,
      h,
      fontSize: ctx.pxToPoints(DEFAULT_FONT_SIZE_PX),
      fontFace: el.text.defaultFontName || DEFAULT_FONT_FAMILY,
      color: el.text.defaultColor ? parseColor(el.text.defaultColor).hex : '#000000',
      paraSpaceBefore: ctx.pxToPoints(5),
      valign: el.text.align,
    };
    if (el.rotate) labelOpts.rotate = el.rotate;
    pptxSlide.addText(runs, labelOpts);
  }

  if (el.pattern) {
    const patternData = await ctx.loadAssetData(el.pattern, 'pattern');
    if (patternData) {
      const patternOpts: pptxgen.ImageProps = { data: patternData, x, y, w, h };
      if (el.flipH) patternOpts.flipH = el.flipH;
      if (el.flipV) patternOpts.flipV = el.flipV;
      if (el.rotate) patternOpts.rotate = el.rotate;
      if (hyperlink) patternOpts.hyperlink = hyperlink;
      pptxSlide.addImage(patternOpts);
    }
  }
}

function exportLineElement(pptxSlide: pptxgen.Slide, el: PPTLineElement, ctx: ExportContext): void {
  const path = getLineElementPath(el);
  const { minX, maxX, minY, maxY } = getElementRange(el);

  // Translate custom geometry points into the expanded bounding box frame so
  // negative control points and non-zero start offsets remain unclipped.
  const points = scalePathPoints(toPoints(path), ctx, undefined, {
    x: minX - el.left,
    y: minY - el.top,
  });
  const stroke = parseColor(el.color);

  const lineOpts: pptxgen.ShapeProps = {
    x: ctx.pxToInches(minX),
    y: ctx.pxToInches(minY),
    w: ctx.pxToInches(maxX - minX),
    h: ctx.pxToInches(maxY - minY),
    line: {
      color: stroke.hex,
      transparency: toTransparency(stroke.alpha),
      width: ctx.pxToPoints(el.width),
      dashType: DASH_STYLES[el.style] || 'solid',
      beginArrowType: el.points[0] ? 'arrow' : 'none',
      endArrowType: el.points[1] ? 'arrow' : 'none',
    },
    points,
  };
  if (el.shadow) lineOpts.shadow = buildShadowProps(el.shadow, ctx);

  pptxSlide.addShape('custGeom' as pptxgen.ShapeType, lineOpts);
}

function expandChartPalette(themeColors: readonly string[]): string[] {
  if (themeColors.length >= CHART_PALETTE_SIZE) {
    return themeColors.slice(0, CHART_PALETTE_SIZE).map((c) => parseColor(c).hex);
  }
  if (themeColors.length === 0) {
    return tinycolor('#5b9bd5')
      .analogous(CHART_PALETTE_SIZE)
      .map((c) => parseColor(c.toHexString()).hex);
  }
  if (themeColors.length === 1) {
    return tinycolor(themeColors[0])
      .analogous(CHART_PALETTE_SIZE)
      .map((c) => parseColor(c.toHexString()).hex);
  }
  const extraCount = CHART_PALETTE_SIZE + 1 - themeColors.length;
  const generated = tinycolor(themeColors[themeColors.length - 1])
    .analogous(extraCount)
    .map((c) => c.toHexString());
  return [...themeColors.slice(0, -1), ...generated].map((c) => parseColor(c).hex);
}

function exportChartElement(
  pptxSlide: pptxgen.Slide,
  el: PPTChartElement,
  ctx: ExportContext,
  chartTypes: pptxgen['ChartType'],
): void {
  const seriesData = el.data.series.map((values, index) => ({
    name: chartSeriesName(el.data.legends?.[index], index),
    labels: el.data.labels,
    values,
  }));

  const palette = expandChartPalette(el.themeColors);
  const isRadial = el.chartType === 'pie' || el.chartType === 'ring';
  const labelColor = parseColor(el.textColor || '#000000').hex;
  const axisFontPt = ctx.pxToPoints(14);

  const chartOpts: pptxgen.IChartOpts = {
    x: ctx.pxToInches(el.left),
    y: ctx.pxToInches(el.top),
    w: ctx.pxToInches(el.width),
    h: ctx.pxToInches(el.height),
    chartColors: isRadial ? palette : palette.slice(0, el.data.series.length),
    catAxisLabelColor: labelColor,
    valAxisLabelColor: labelColor,
    catAxisLabelFontSize: axisFontPt,
    valAxisLabelFontSize: axisFontPt,
  };

  if (el.fill || el.outline) {
    const plotArea: pptxgen.IChartPropsFillLine = {};
    if (el.fill) plotArea.fill = { color: parseColor(el.fill).hex };
    if (el.outline?.width && el.outline?.color) {
      plotArea.border = {
        pt: ctx.pxToPoints(el.outline.width),
        color: parseColor(el.outline.color).hex,
      };
    }
    chartOpts.plotArea = plotArea;
  }

  if ((el.data.series.length > 1 && el.chartType !== 'scatter') || isRadial) {
    chartOpts.showLegend = true;
    chartOpts.legendPos = 'b';
    chartOpts.legendColor = labelColor;
    chartOpts.legendFontSize = axisFontPt;
  }

  let chartType = chartTypes.bar;
  switch (el.chartType) {
    case 'bar':
      chartType = chartTypes.bar;
      chartOpts.barDir = 'col';
      if (el.options?.stack) chartOpts.barGrouping = 'stacked';
      break;
    case 'column':
      chartType = chartTypes.bar;
      chartOpts.barDir = 'bar';
      if (el.options?.stack) chartOpts.barGrouping = 'stacked';
      break;
    case 'line':
      chartType = chartTypes.line;
      if (el.options?.lineSmooth) chartOpts.lineSmooth = true;
      break;
    case 'area':
      chartType = chartTypes.area;
      break;
    case 'radar':
      chartType = chartTypes.radar;
      break;
    case 'scatter':
      chartType = chartTypes.scatter;
      chartOpts.lineSize = 0;
      break;
    case 'pie':
      chartType = chartTypes.pie;
      break;
    case 'ring':
      chartType = chartTypes.doughnut;
      chartOpts.holeSize = 60;
      break;
  }

  pptxSlide.addChart(chartType, seriesData, chartOpts);
}

function collectCoveredCells(rows: PPTTableElement['data']): Set<string> {
  const covered = new Set<string>();
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    for (let c = 0; c < row.length; c++) {
      const { colspan, rowspan } = row[c];
      if (colspan <= 1 && rowspan <= 1) continue;
      for (let dr = 0; dr < rowspan; dr++) {
        for (let dc = dr === 0 ? 1 : 0; dc < colspan; dc++) {
          covered.add(`${r + dr}_${c + dc}`);
        }
      }
    }
  }
  return covered;
}

function exportTableElement(
  pptxSlide: pptxgen.Slide,
  el: PPTTableElement,
  ctx: ExportContext,
): void {
  const covered = collectCoveredCells(el.data);
  const theme = el.theme;
  const primaryFill = theme ? parseColor(theme.color) : null;
  const alternatingFills = theme
    ? getTableSubThemeColor(theme.color).map((shade) => parseColor(shade))
    : [];

  const rows: pptxgen.TableRow[] = [];
  for (let r = 0; r < el.data.length; r++) {
    const sourceRow = el.data[r];
    const pptxRow: pptxgen.TableCell[] = [];

    for (let c = 0; c < sourceRow.length; c++) {
      if (covered.has(`${r}_${c}`)) continue;

      const cell = sourceRow[c];
      const cellOpts: pptxgen.TableCellProps = {
        colspan: cell.colspan,
        rowspan: cell.rowspan,
        bold: Boolean(cell.style?.bold),
        italic: Boolean(cell.style?.em),
        underline: { style: cell.style?.underline ? 'sng' : 'none' },
        align: cell.style?.align || 'left',
        valign: 'middle',
        fontFace: cell.style?.fontname || DEFAULT_FONT_FAMILY,
        fontSize: ctx.pxToPoints(cell.style?.fontsize ? parseInt(cell.style.fontsize, 10) : 14),
      };

      if (theme && primaryFill) {
        let themed = r % 2 === 0 ? alternatingFills[1] : alternatingFills[0];
        if (
          (theme.rowHeader && r === 0) ||
          (theme.rowFooter && r === el.data.length - 1) ||
          (theme.colHeader && c === 0) ||
          (theme.colFooter && c === sourceRow.length - 1)
        ) {
          themed = primaryFill;
        }
        cellOpts.fill = {
          color: themed.hex,
          transparency: toTransparency(themed.alpha),
        };
      }

      if (cell.style?.backcolor) {
        const customFill = parseColor(cell.style.backcolor);
        cellOpts.fill = {
          color: customFill.hex,
          transparency: toTransparency(customFill.alpha),
        };
      }

      if (cell.style?.color) {
        cellOpts.color = parseColor(cell.style.color).hex;
      }

      pptxRow.push({ text: proseToPlainText(cell.text), options: cellOpts });
    }

    if (pptxRow.length > 0) rows.push(pptxRow);
  }

  const tableOpts: pptxgen.TableProps = {
    x: ctx.pxToInches(el.left),
    y: ctx.pxToInches(el.top),
    w: ctx.pxToInches(el.width),
    h: ctx.pxToInches(el.height),
    colW: el.colWidths.map((fraction) => ctx.pxToInches(el.width * fraction)),
  };

  if (el.theme) tableOpts.fill = { color: '#ffffff' };
  if (el.outline?.width && el.outline?.color) {
    tableOpts.border = {
      type: el.outline.style === 'solid' ? 'solid' : 'dash',
      pt: ctx.pxToPoints(el.outline.width),
      color: parseColor(el.outline.color).hex,
    };
  }

  pptxSlide.addTable(rows, tableOpts);
}

function exportLatexElement(
  pptxSlide: pptxgen.Slide,
  el: PPTLatexElement,
  ctx: ExportContext,
  convertLatexToOmml: typeof import('./latex-to-omml.js').latexToOmml,
): void {
  const lineBreakCount = (el.latex?.match(/\\\\/g) || []).length;
  const lineCount = lineBreakCount + 1;
  const fontSize = Math.round(ctx.pxToPoints(el.height) / (lineCount * 3));
  const omml = el.latex ? convertLatexToOmml(el.latex, fontSize, el.color) : null;

  if (omml) {
    pptxSlide.addFormula({
      omml,
      x: ctx.pxToInches(el.left),
      y: ctx.pxToInches(el.top),
      w: ctx.pxToInches(el.width),
      h: ctx.pxToInches(el.height),
      fontSize,
      align: el.align,
    });
    return;
  }

  if (!el.path) return;

  const bounds = getSvgPathRange(el.path);
  const strokeWidth = el.strokeWidth || 0;
  const vbX = bounds.minX - strokeWidth;
  const vbY = bounds.minY - strokeWidth;
  const vbW = bounds.maxX - bounds.minX + strokeWidth * 2;
  const vbH = bounds.maxY - bounds.minY + strokeWidth * 2;

  const svgUri = buildSvgDataUri(
    {
      width: el.width,
      height: el.height,
      viewBox: `${vbX} ${vbY} ${vbW} ${vbH}`,
      stroke: el.color || '#000000',
      'stroke-width': strokeWidth,
      fill: 'none',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    },
    { d: el.path },
  );

  const imgOpts: pptxgen.ImageProps = {
    data: svgUri,
    x: ctx.pxToInches(el.left),
    y: ctx.pxToInches(el.top),
    w: ctx.pxToInches(el.width),
    h: ctx.pxToInches(el.height),
  };
  if (el.link) {
    const hyperlink = resolveHyperlink(el.link, ctx.slideNumbers);
    if (hyperlink) imgOpts.hyperlink = hyperlink;
  }
  pptxSlide.addImage(imgOpts);
}

async function exportMediaElement(
  pptxSlide: pptxgen.Slide,
  el: PPTVideoElement | PPTAudioElement,
  ctx: ExportContext,
): Promise<void> {
  const sourceRef =
    el.type === 'video' && !isConcreteMediaAddress(el.src) ? (el.mediaRef ?? el.src) : el.src;
  const resolvedSrc = await ctx.resolveSource(
    sourceRef,
    el.type,
    el.type === 'video' ? el : undefined,
  );
  if (!resolvedSrc) return;

  try {
    const data = await ctx.readAssetData(resolvedSrc);
    if (!data) return;

    const pathExt = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(resolvedSrc)?.[1];
    const declaredExt = el.ext && /^[a-z0-9]+$/i.test(el.ext) ? el.ext : undefined;
    const dataMime = /^data:([^;,]+)/i.exec(data)?.[1].toLowerCase();

    const mediaOpts: pptxgen.MediaProps = {
      x: ctx.pxToInches(el.left),
      y: ctx.pxToInches(el.top),
      w: ctx.pxToInches(el.width),
      h: ctx.pxToInches(el.height),
      data,
      type: el.type,
      extn:
        pathExt ??
        declaredExt ??
        (dataMime && MEDIA_EXT_BY_MIME.get(dataMime)) ??
        (el.type === 'video' ? 'mp4' : 'mp3'),
    };

    if (el.type === 'video') {
      let cover = await ctx.loadAssetData(el.poster, 'poster', el);
      if (!cover && ctx.captureVideoPoster) {
        try {
          cover = await ctx.captureVideoPoster(resolvedSrc, el.width, el.height);
        } catch {
          // Fall back to pptxgenjs's built-in poster when capture fails.
        }
      }
      if (cover) mediaOpts.cover = cover;
    }

    pptxSlide.addMedia(mediaOpts);
  } catch (err) {
    ctx.onWarning?.(`Failed to embed ${el.type} element:`, err);
  }
}

// ── Manifest Parity & QR Helpers ──

/**
 * Derive the document-wide candidate set for PPTX media resolution through the
 * standard manifest. The PPTX document is the ordered slide list it renders;
 * speaker-note actions and non-rendered whiteboards are intentionally outside
 * this media scope.
 */
export function derivePptxMediaReferenceSet(slides: readonly Slide[]): ReadonlySet<string> {
  const scenes = slides.map((slide, index) => ({
    id: `pptx-slide-${index}`,
    stageId: 'pptx-export',
    type: 'slide' as const,
    title: '',
    order: index,
    content: { type: 'slide' as const, canvas: slide },
  }));
  return new Set(enumerateAssetManifest({ stage: {}, scenes }).entries.map(({ ref }) => ref));
}

/**
 * Pin the manifest and layout walks together. Element iteration remains
 * necessary for coordinates, z-order and video binding selection; it may not
 * introduce or omit a media role relative to the manifest.
 */
export function assertPptxMediaReferenceParity(
  slides: readonly Slide[],
  manifestRefs: ReadonlySet<string>,
): void {
  const layoutRefs = new Set<string>();
  for (const slide of slides) {
    for (const slot of slideMediaSlotDescriptors(slide)) {
      if (slot.ref) layoutRefs.add(slot.ref);
    }
  }
  const missingFromLayout = [...manifestRefs].filter((ref) => !layoutRefs.has(ref));
  const missingFromManifest = [...layoutRefs].filter((ref) => !manifestRefs.has(ref));
  if (missingFromLayout.length > 0 || missingFromManifest.length > 0) {
    throw new Error(
      `PPTX media manifest/layout mismatch: ` +
        `manifest-only=${JSON.stringify(missingFromLayout)}, ` +
        `layout-only=${JSON.stringify(missingFromManifest)}`,
    );
  }
}

/**
 * Encode a QR code for a placeholder link, dropping the QR image instead of
 * aborting export if the URL exceeds QR byte capacity.
 */
async function qrDataUrlFor(
  url: string,
  onWarning: PptxExportOptions['onWarning'],
): Promise<string | undefined> {
  try {
    return await qrPngDataUrl(url);
  } catch (err) {
    onWarning?.(`Skipping QR code for a ${url.length}-char url:`, err);
    return undefined;
  }
}

// ── Public Entry Point ──

/** Serialize slide DSL in a browser or Node without implicit file or network access. */
export async function exportPptx(
  slides: readonly Slide[],
  options: PptxExportOptions = {},
): Promise<Blob> {
  const [{ default: PptxGen }, { latexToOmml }] = await Promise.all([
    import('#pptxgenjs'),
    import('./latex-to-omml.js'),
  ]);

  const {
    viewportSize = slides[0]?.viewportSize ?? 960,
    viewportRatio = slides[0]?.viewportRatio ?? 9 / 16,
    ratioPx2Inch = viewportSize / 10,
    ratioPx2Pt = ratioPx2Inch / 72,
    deck = slidesOnlyDeck(slides.length),
    fetchAsset,
    resolveMedia,
    rasterizeSvg,
    captureVideoPoster,
    onWarning,
  } = options;

  const pptx = new PptxGen();
  if (rasterizeSvg) {
    pptx.rasterizeSvg = async (dataUri) => {
      try {
        const base64Body = dataUri.slice(dataUri.indexOf(',') + 1);
        const svgBytes = Uint8Array.from(atob(base64Body), (char) => char.charCodeAt(0));
        const pngBytes = await rasterizeSvg(svgBytes);
        return pngBytes && toDataUri(pngBytes, 'image/png');
      } catch (error) {
        onWarning?.('Failed to draw an SVG as PNG:', error);
        return undefined;
      }
    };
  }

  const resolveSource = (ref: string | undefined, kind: PptxAssetKind, video?: PPTVideoElement) =>
    resolveMedia ? resolveMedia({ ref, kind, video }) : Promise.resolve(ref);

  const readAssetData = async (ref: string): Promise<string | undefined> => {
    if (/^data:[^,]+;base64,/i.test(ref)) return ref;
    const blob = await fetchAsset?.(ref);
    if (!blob) return undefined;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return toDataUri(bytes, resolveAssetContentType(ref, blob.type));
  };

  const loadAssetData = async (
    ref: string | undefined,
    kind: PptxAssetKind,
    video?: PPTVideoElement,
  ): Promise<string | undefined> => {
    const source = await resolveSource(ref, kind, video);
    if (!source) return undefined;
    try {
      return await readAssetData(source);
    } catch (error) {
      onWarning?.(`Failed to fetch PPTX ${kind} asset: ${source}`, error);
      return undefined;
    }
  };

  pptx.defineLayout({ name: 'CANVAS', width: 10, height: 10 * viewportRatio });
  pptx.layout = 'CANVAS';

  const slideNumbers = pptxSlideNumbers(deck, slides);
  const placeholderStyle = placeholderStyleFor(slides);

  const ctx: ExportContext = {
    viewportSize,
    viewportRatio,
    pxToInches: (px) => px / ratioPx2Inch,
    pxToPoints: (px) => px / ratioPx2Pt,
    slideNumbers,
    resolveSource,
    readAssetData,
    loadAssetData,
    captureVideoPoster,
    onWarning,
  };

  for (const entry of deck) {
    const pptxSlide = pptx.addSlide();

    if (entry.kind === 'placeholder') {
      if (entry.placeholder.notes) pptxSlide.addNotes(entry.placeholder.notes);
      const onlineUrl = entry.placeholder.online?.url;
      renderScenePlaceholder(
        pptxSlide,
        entry.placeholder,
        placeholderStyle,
        { viewportSize, viewportRatio },
        { ratioPx2Inch, ratioPx2Pt },
        onlineUrl ? await qrDataUrlFor(onlineUrl, onWarning) : undefined,
      );
      continue;
    }

    const slideIdx = entry.slideIndex;
    const slide = slides[slideIdx];
    const notes = options.speakerNotes?.[slideIdx];
    if (notes) pptxSlide.addNotes(notes);

    await applySlideBackground(pptxSlide, slide, ctx);
    if (!slide.elements) continue;

    for (const sourceElement of slide.elements) {
      // Export the same bounded text projection that playback uses for
      // historical shapes whose geometry cannot be parsed or scaled safely.
      const el =
        sourceElement.type === 'shape' &&
        !validateShapeGeometry(sourceElement, RENDER_PATH_LIMITS).ok
          ? shapeToTextFallback(sourceElement)
          : sourceElement;
      if (!el) continue;

      switch (el.type) {
        case 'text':
          exportTextElement(pptxSlide, el, ctx);
          break;
        case 'image':
          await exportImageElement(pptxSlide, el, ctx);
          break;
        case 'shape':
          await exportShapeElement(pptxSlide, el, ctx);
          break;
        case 'line':
          exportLineElement(pptxSlide, el, ctx);
          break;
        case 'chart':
          exportChartElement(pptxSlide, el, ctx, pptx.ChartType);
          break;
        case 'table':
          exportTableElement(pptxSlide, el, ctx);
          break;
        case 'latex':
          exportLatexElement(pptxSlide, el, ctx, latexToOmml);
          break;
        case 'video':
        case 'audio':
          await exportMediaElement(pptxSlide, el, ctx);
          break;
      }
    }
  }

  return (await pptx.write({ outputType: 'blob' })) as Blob;
}

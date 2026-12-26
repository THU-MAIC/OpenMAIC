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
  type PPTElementOutline,
  type PPTElementShadow,
  type PPTElementLink,
  type PPTVideoElement,
} from '@openmaic/dsl';
import { type AST, toAST } from './html-parser/index.js';
import { type SvgPoints, toPoints, getSvgPathRange } from './svg-path-parser.js';
import { inlineMathSource, proseToPlainText } from './pptx-rich-text.js';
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

const DEFAULT_FONT_SIZE = 16;
const DEFAULT_FONT_FAMILY = 'Microsoft YaHei';

// ── Color formatting ──

function formatColor(_color: string) {
  if (!_color) {
    return { alpha: 0, color: '#000000' };
  }
  const c = tinycolor(_color);
  const alpha = c.getAlpha();
  const color = alpha === 0 ? '#ffffff' : c.setAlpha(1).toHexString();
  return { alpha, color };
}

type FormatColor = ReturnType<typeof formatColor>;

// ── HTML → pptxgenjs TextProps ──

function formatHTML(html: string, ratioPx2Pt: number, slideNumbers: ReadonlyMap<string, number>) {
  const ast = toAST(html);
  let bulletFlag = false;
  let indent = 0;

  const slices: pptxgen.TextProps[] = [];

  const parse = (obj: AST[], baseStyleObj: Record<string, string> = {}) => {
    for (const item of obj) {
      const isBlockTag = 'tagName' in item && ['div', 'li', 'p'].includes(item.tagName);

      if (isBlockTag && slices.length) {
        const lastSlice = slices[slices.length - 1];
        if (!lastSlice.options) lastSlice.options = {};
        lastSlice.options.breakLine = true;
      }

      const styleObj = { ...baseStyleObj };
      const styleAttr =
        'attributes' in item ? item.attributes.find((attr) => attr.key === 'style') : null;
      if (styleAttr && styleAttr.value) {
        const styleArr = styleAttr.value.split(';');
        for (const styleItem of styleArr) {
          const match = styleItem.match(/([^:]+):\s*(.+)/);
          if (match) {
            const [key, value] = [match[1].trim(), match[2].trim()];
            if (key && value) styleObj[key] = value;
          }
        }
      }

      if ('tagName' in item) {
        if (item.tagName === 'em') styleObj['font-style'] = 'italic';
        if (item.tagName === 'strong') styleObj['font-weight'] = 'bold';
        if (item.tagName === 'sup') styleObj['vertical-align'] = 'super';
        if (item.tagName === 'sub') styleObj['vertical-align'] = 'sub';
        if (item.tagName === 'a') {
          const attr = item.attributes.find((a) => a.key === 'href');
          styleObj['href'] = attr?.value || '';
        }
        if (item.tagName === 'ul') styleObj['list-type'] = 'ul';
        if (item.tagName === 'ol') styleObj['list-type'] = 'ol';
        if (item.tagName === 'li') bulletFlag = true;
        if (item.tagName === 'p') {
          if ('attributes' in item) {
            const dataIndentAttr = item.attributes.find((a) => a.key === 'data-indent');
            if (dataIndentAttr && dataIndentAttr.value) indent = +dataIndentAttr.value;
          }
        }
      }

      // An inline formula is one run holding its LaTeX source, never the
      // text of its rendered KaTeX tree.
      const mathSource = inlineMathSource(item);

      if ('tagName' in item && item.tagName === 'br') {
        slices.push({ text: '', options: { breakLine: true } });
      } else if ('content' in item || mathSource !== null) {
        const text =
          mathSource !== null
            ? mathSource
            : (item as { content: string }).content
                .replace(/&nbsp;/g, ' ')
                .replace(/&gt;/g, '>')
                .replace(/&lt;/g, '<')
                .replace(/&amp;/g, '&')
                .replace(/\n/g, '');
        const options: pptxgen.TextPropsOptions = {};

        if (styleObj['font-size']) {
          options.fontSize = parseInt(styleObj['font-size']) / ratioPx2Pt;
        }
        if (styleObj['color']) {
          options.color = formatColor(styleObj['color']).color;
        }
        if (styleObj['background-color']) {
          options.highlight = formatColor(styleObj['background-color']).color;
        }
        if (styleObj['text-decoration-line']) {
          if (styleObj['text-decoration-line'].indexOf('underline') !== -1) {
            options.underline = {
              color: options.color || '#000000',
              style: 'sng',
            };
          }
          if (styleObj['text-decoration-line'].indexOf('line-through') !== -1) {
            options.strike = 'sngStrike';
          }
        }
        if (styleObj['text-decoration']) {
          if (styleObj['text-decoration'].indexOf('underline') !== -1) {
            options.underline = {
              color: options.color || '#000000',
              style: 'sng',
            };
          }
          if (styleObj['text-decoration'].indexOf('line-through') !== -1) {
            options.strike = 'sngStrike';
          }
        }
        if (styleObj['vertical-align']) {
          if (styleObj['vertical-align'] === 'super') options.superscript = true;
          if (styleObj['vertical-align'] === 'sub') options.subscript = true;
        }
        if (styleObj['text-align']) options.align = styleObj['text-align'] as pptxgen.HAlign;
        if (styleObj['font-weight']) options.bold = styleObj['font-weight'] === 'bold';
        if (styleObj['font-style']) options.italic = styleObj['font-style'] === 'italic';
        if (styleObj['font-family']) options.fontFace = styleObj['font-family'];
        if (styleObj['href']) {
          const href = styleObj['href'];
          const link = getLinkOption(
            href.startsWith('#slide-')
              ? { type: 'slide', target: href.slice('#slide-'.length) }
              : { type: 'web', target: href },
            slideNumbers,
          );
          if (link) options.hyperlink = link;
        }

        if (bulletFlag && styleObj['list-type'] === 'ol') {
          options.bullet = {
            type: 'number',
            indent: (options.fontSize || DEFAULT_FONT_SIZE) * 1.25,
          };
          options.paraSpaceBefore = 0.1;
          bulletFlag = false;
        }
        if (bulletFlag && styleObj['list-type'] === 'ul') {
          options.bullet = {
            indent: (options.fontSize || DEFAULT_FONT_SIZE) * 1.25,
          };
          options.paraSpaceBefore = 0.1;
          bulletFlag = false;
        }
        if (indent) {
          options.indentLevel = indent;
          indent = 0;
        }

        slices.push({ text, options });
      } else if ('children' in item) parse(item.children, styleObj);
    }
  };
  parse(ast);
  return slices;
}

// ── SVG path → pptxgenjs points ──

type Points = Array<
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
  | { close: true }
>;

function formatPoints(
  points: SvgPoints,
  ratioPx2Inch: number,
  scale = { x: 1, y: 1 },
  origin = { x: 0, y: 0 },
): Points {
  return points.map((point) => {
    if (point.close !== undefined) {
      return { close: true };
    } else if (point.type === 'M') {
      return {
        x: (((point.x as number) - origin.x) / ratioPx2Inch) * scale.x,
        y: (((point.y as number) - origin.y) / ratioPx2Inch) * scale.y,
        moveTo: true,
      };
    } else if (point.curve) {
      if (point.curve.type === 'cubic') {
        return {
          x: (((point.x as number) - origin.x) / ratioPx2Inch) * scale.x,
          y: (((point.y as number) - origin.y) / ratioPx2Inch) * scale.y,
          curve: {
            type: 'cubic' as const,
            x1: (((point.curve.x1 as number) - origin.x) / ratioPx2Inch) * scale.x,
            y1: (((point.curve.y1 as number) - origin.y) / ratioPx2Inch) * scale.y,
            x2: (((point.curve.x2 as number) - origin.x) / ratioPx2Inch) * scale.x,
            y2: (((point.curve.y2 as number) - origin.y) / ratioPx2Inch) * scale.y,
          },
        };
      } else if (point.curve.type === 'quadratic') {
        return {
          x: (((point.x as number) - origin.x) / ratioPx2Inch) * scale.x,
          y: (((point.y as number) - origin.y) / ratioPx2Inch) * scale.y,
          curve: {
            type: 'quadratic' as const,
            x1: (((point.curve.x1 as number) - origin.x) / ratioPx2Inch) * scale.x,
            y1: (((point.curve.y1 as number) - origin.y) / ratioPx2Inch) * scale.y,
          },
        };
      }
    }
    return {
      x: (((point.x as number) - origin.x) / ratioPx2Inch) * scale.x,
      y: (((point.y as number) - origin.y) / ratioPx2Inch) * scale.y,
    };
  });
}

// ── Shadow config ──

function getShadowOption(shadow: PPTElementShadow, ratioPx2Pt: number): pptxgen.ShadowProps {
  const c = formatColor(shadow.color);
  const { h, v } = shadow;

  let offset = 4;
  let angle = 45;

  if (h === 0 && v === 0) {
    offset = 4;
    angle = 45;
  } else if (h === 0) {
    if (v > 0) {
      offset = v;
      angle = 90;
    } else {
      offset = -v;
      angle = 270;
    }
  } else if (v === 0) {
    if (h > 0) {
      offset = h;
      angle = 1;
    } else {
      offset = -h;
      angle = 180;
    }
  } else if (h > 0 && v > 0) {
    offset = Math.max(h, v);
    angle = 45;
  } else if (h > 0 && v < 0) {
    offset = Math.max(h, -v);
    angle = 315;
  } else if (h < 0 && v > 0) {
    offset = Math.max(-h, v);
    angle = 135;
  } else if (h < 0 && v < 0) {
    offset = Math.max(-h, -v);
    angle = 225;
  }

  return {
    type: 'outer',
    color: c.color.replace('#', ''),
    opacity: c.alpha,
    // pptxgenjs shadow blur AND offset are in points; the source model is in
    // pixels. blur was converted but offset was not, so shadows exported ~33%
    // too far at the default viewport (ratioPx2Pt = 96/72 × viewportSize/960).
    blur: shadow.blur / ratioPx2Pt,
    offset: offset / ratioPx2Pt,
    angle,
  };
}

// ── Outline config ──

const dashTypeMap: Record<string, string> = {
  solid: 'solid',
  dashed: 'dash',
  dotted: 'sysDot',
};

function getOutlineOption(outline: PPTElementOutline, ratioPx2Pt: number): pptxgen.ShapeLineProps {
  const c = formatColor(outline?.color || '#000000');
  return {
    color: c.color,
    transparency: (1 - c.alpha) * 100,
    width: (outline.width || 1) / ratioPx2Pt,
    dashType: outline.style ? (dashTypeMap[outline.style] as 'solid' | 'dash' | 'sysDot') : 'solid',
  };
}

// ── Link config ──

// `slideNumbers` maps a slide id to its 1-based PPTX slide number. It is not
// the index in `slides`: placeholder slides for non-slide scenes sit in between.
function getLinkOption(
  link: PPTElementLink,
  slideNumbers: ReadonlyMap<string, number>,
): pptxgen.HyperlinkProps | null {
  const { type, target } = link;
  if (type === 'web') return { url: target };
  if (type === 'slide') {
    const slideNumber = slideNumbers.get(target);
    if (slideNumber !== undefined) return { slide: slideNumber };
  }
  return null;
}

// ── Image helpers ──

function isSVGImage(url: string) {
  return /^data:image\/svg\+xml[;,]/i.test(url);
}

const imageTypesByExtension = new Map([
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

const mediaExtensionsByType = new Map([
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

function assetContentType(ref: string, type: string): string {
  if (type && type !== 'application/octet-stream') return type;
  const extension = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(ref)?.[1].toLowerCase();
  return (extension && imageTypesByExtension.get(extension)) || 'application/octet-stream';
}

function svgDataUri(svg: Record<string, string | number>, path: Record<string, string | number>) {
  const attributes = (values: Record<string, string | number>) =>
    Object.entries(values)
      .map(
        ([name, value]) =>
          `${name}="${String(value).replace(/[&<"]/g, (char) =>
            char === '&' ? '&amp;' : char === '<' ? '&lt;' : '&quot;',
          )}"`,
      )
      .join(' ');
  const markup = `<svg xmlns="http://www.w3.org/2000/svg" ${attributes(svg)}><path ${attributes(path)}/></svg>`;
  return toDataUri(new TextEncoder().encode(markup), 'image/svg+xml');
}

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
 * A QR code cannot hold an arbitrarily long url — `uqr` rejects anything past
 * its byte capacity. The code is a convenience; the hyperlink is the content,
 * so a failed encode drops the image instead of aborting the whole export.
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
    onWarning,
  } = options;
  const pptx = new PptxGen();
  if (rasterizeSvg) {
    pptx.rasterizeSvg = async (dataUri) => {
      try {
        const encoded = dataUri.slice(dataUri.indexOf(',') + 1);
        const png = await rasterizeSvg(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)));
        return png && toDataUri(png, 'image/png');
      } catch (error) {
        onWarning?.('Failed to draw an SVG as PNG:', error);
        return undefined;
      }
    };
  }
  const sourceFor = (ref: string | undefined, kind: PptxAssetKind, video?: PPTVideoElement) =>
    resolveMedia ? resolveMedia({ ref, kind, video }) : Promise.resolve(ref);
  const readAsset = async (ref: string): Promise<string | undefined> => {
    if (/^data:[^,]+;base64,/i.test(ref)) return ref;
    const blob = await fetchAsset?.(ref);
    return blob
      ? toDataUri(new Uint8Array(await blob.arrayBuffer()), assetContentType(ref, blob.type))
      : undefined;
  };
  const dataFor = async (ref: string | undefined, kind: PptxAssetKind, video?: PPTVideoElement) => {
    const source = await sourceFor(ref, kind, video);
    try {
      return source ? await readAsset(source) : undefined;
    } catch (error) {
      onWarning?.(`Failed to fetch PPTX ${kind} asset: ${source}`, error);
      return undefined;
    }
  };

  // Set layout based on aspect ratio
  if (viewportRatio === 0.625) pptx.layout = 'LAYOUT_16x10';
  else if (viewportRatio === 0.75) pptx.layout = 'LAYOUT_4x3';
  else pptx.layout = 'LAYOUT_16x9';

  const slideNumbers = pptxSlideNumbers(deck, slides);
  const placeholderStyle = placeholderStyleFor(slides);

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

    // ── Speaker Notes ──
    const notes = options.speakerNotes?.[slideIdx];
    if (notes) pptxSlide.addNotes(notes);

    // ── Background ──
    if (slide.background) {
      const bg = slide.background;
      if (bg.type === 'image' && bg.image) {
        const resolvedSrc = await dataFor(bg.image.src, 'background');
        if (!resolvedSrc) {
          // Missing generated backgrounds stay empty instead of leaking an opaque ref to pptxgen.
        } else if (isSVGImage(resolvedSrc)) {
          pptxSlide.addImage({
            data: resolvedSrc,
            x: 0,
            y: 0,
            w: viewportSize / ratioPx2Inch,
            h: (viewportSize * viewportRatio) / ratioPx2Inch,
          });
        } else {
          // The writer derives a background's media extension from its path,
          // even when all of its bytes are supplied inline.
          const extension = /^data:image\/([a-z0-9]+)[;,]/i.exec(resolvedSrc)?.[1] ?? 'png';
          pptxSlide.background = { data: resolvedSrc, path: `preencoded.${extension}` };
        }
      } else if (bg.type === 'solid' && bg.color) {
        const c = formatColor(bg.color);
        pptxSlide.background = {
          color: c.color,
          transparency: (1 - c.alpha) * 100,
        };
      } else if (bg.type === 'gradient' && bg.gradient) {
        const colors = bg.gradient.colors;
        const color1 = colors[0].color;
        const color2 = colors[colors.length - 1].color;
        const mixed = tinycolor.mix(color1, color2).toHexString();
        const c = formatColor(mixed);
        pptxSlide.background = {
          color: c.color,
          transparency: (1 - c.alpha) * 100,
        };
      }
    }

    if (!slide.elements) continue;

    // ── Elements ──
    for (const sourceElement of slide.elements) {
      // Export the same bounded text projection that playback uses, including
      // historical shapes whose geometry cannot be parsed or scaled safely.
      const el =
        sourceElement.type === 'shape' &&
        !validateShapeGeometry(sourceElement, RENDER_PATH_LIMITS).ok
          ? shapeToTextFallback(sourceElement)
          : sourceElement;
      if (!el) continue;
      // ── TEXT ──
      if (el.type === 'text') {
        const textProps = formatHTML(el.content, ratioPx2Pt, slideNumbers);
        const options: pptxgen.TextPropsOptions = {
          x: el.left / ratioPx2Inch,
          y: el.top / ratioPx2Inch,
          w: el.width / ratioPx2Inch,
          h: el.height / ratioPx2Inch,
          fontSize: DEFAULT_FONT_SIZE / ratioPx2Pt,
          fontFace: el.defaultFontName || DEFAULT_FONT_FAMILY,
          color: '#000000',
          valign: el.vAlign ?? 'top',
          margin: 10 / ratioPx2Pt,
          paraSpaceBefore: 5 / ratioPx2Pt,
          lineSpacingMultiple: 1.5 / 1.25,
          autoFit: true,
        };
        if (el.rotate) options.rotate = el.rotate;
        if (el.wordSpace) options.charSpacing = el.wordSpace / ratioPx2Pt;
        if (el.lineHeight) options.lineSpacingMultiple = el.lineHeight / 1.25;
        if (el.fill) {
          const c = formatColor(el.fill);
          const opacity = el.opacity === undefined ? 1 : el.opacity;
          options.fill = {
            color: c.color,
            transparency: (1 - c.alpha * opacity) * 100,
          };
        }
        if (el.defaultColor) options.color = formatColor(el.defaultColor).color;
        if (el.defaultFontName) options.fontFace = el.defaultFontName;
        if (el.shadow) options.shadow = getShadowOption(el.shadow, ratioPx2Pt);
        if (el.outline?.width) options.line = getOutlineOption(el.outline, ratioPx2Pt);
        if (el.opacity !== undefined) options.transparency = (1 - el.opacity) * 100;
        if (el.paragraphSpace !== undefined)
          options.paraSpaceBefore = el.paragraphSpace / ratioPx2Pt;
        if (el.vertical) options.vert = 'eaVert';
        pptxSlide.addText(textProps, options);
        if (el.link) {
          const hyperlink = getLinkOption(el.link, slideNumbers);
          if (hyperlink) {
            // PptxGenJS does not create a relationship for hyperlinks on a
            // rich-text box's options (it emits rIdundefined). A transparent
            // shape above the label also makes the whole element clickable.
            pptxSlide.addShape('rect' as pptxgen.ShapeType, {
              x: options.x,
              y: options.y,
              w: options.w,
              h: options.h,
              rotate: options.rotate,
              fill: { color: '#ffffff', transparency: 100 },
              line: { color: '#ffffff', transparency: 100 },
              hyperlink,
            });
          }
        }
      }

      // ── IMAGE ──
      else if (el.type === 'image') {
        const data = await dataFor(el.src, 'image');
        if (!data) continue;

        const options: pptxgen.ImageProps = {
          data,
          x: el.left / ratioPx2Inch,
          y: el.top / ratioPx2Inch,
          w: el.width / ratioPx2Inch,
          h: el.height / ratioPx2Inch,
        };

        if (el.flipH) options.flipH = el.flipH;
        if (el.flipV) options.flipV = el.flipV;
        if (el.rotate) options.rotate = el.rotate;
        if (el.link) {
          const linkOption = getLinkOption(el.link, slideNumbers);
          if (linkOption) options.hyperlink = linkOption;
        }
        if (el.filters?.opacity) options.transparency = 100 - parseInt(el.filters.opacity);
        if (el.clip) {
          if (el.clip.shape === 'ellipse') options.rounding = true;

          const [start, end] = el.clip.range;
          const [startX, startY] = start;
          const [endX, endY] = end;

          const originW = el.width / ((endX - startX) / ratioPx2Inch);
          const originH = el.height / ((endY - startY) / ratioPx2Inch);

          options.w = originW / ratioPx2Inch;
          options.h = originH / ratioPx2Inch;

          options.sizing = {
            type: 'crop',
            x: ((startX / ratioPx2Inch) * originW) / ratioPx2Inch,
            y: ((startY / ratioPx2Inch) * originH) / ratioPx2Inch,
            w: (((endX - startX) / ratioPx2Inch) * originW) / ratioPx2Inch,
            h: (((endY - startY) / ratioPx2Inch) * originH) / ratioPx2Inch,
          };
        }

        pptxSlide.addImage(options);
      }

      // ── SHAPE ──
      else if (el.type === 'shape') {
        if (el.special) {
          const base64SVG = svgDataUri(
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

          const imgOptions: pptxgen.ImageProps = {
            data: base64SVG,
            x: el.left / ratioPx2Inch,
            y: el.top / ratioPx2Inch,
            w: el.width / ratioPx2Inch,
            h: el.height / ratioPx2Inch,
          };
          if (el.rotate) imgOptions.rotate = el.rotate;
          if (el.flipH) imgOptions.flipH = el.flipH;
          if (el.flipV) imgOptions.flipV = el.flipV;
          if (el.link) {
            const linkOption = getLinkOption(el.link, slideNumbers);
            if (linkOption) imgOptions.hyperlink = linkOption;
          }
          pptxSlide.addImage(imgOptions);
        } else {
          const scale = {
            x: el.width / el.viewBox[0],
            y: el.height / el.viewBox[1],
          };
          const rawPoints = toPoints(el.path);
          if (!rawPoints.length) continue; // Malformed path — toPoints already logged.
          const points = formatPoints(rawPoints, ratioPx2Inch, scale);

          let fillColor = formatColor(el.fill);
          if (el.gradient) {
            const colors = el.gradient.colors;
            const color1 = colors[0].color;
            const color2 = colors[colors.length - 1].color;
            const mixed = tinycolor.mix(color1, color2).toHexString();
            fillColor = formatColor(mixed);
          }
          if (el.pattern) fillColor = formatColor('#00000000');
          const opacity = el.opacity === undefined ? 1 : el.opacity;

          const shapeOptions: pptxgen.ShapeProps = {
            x: el.left / ratioPx2Inch,
            y: el.top / ratioPx2Inch,
            w: el.width / ratioPx2Inch,
            h: el.height / ratioPx2Inch,
            fill: {
              color: fillColor.color,
              transparency: (1 - fillColor.alpha * opacity) * 100,
            },
            points,
          };
          if (el.flipH) shapeOptions.flipH = el.flipH;
          if (el.flipV) shapeOptions.flipV = el.flipV;
          if (el.shadow) shapeOptions.shadow = getShadowOption(el.shadow, ratioPx2Pt);
          if (el.outline?.width) shapeOptions.line = getOutlineOption(el.outline, ratioPx2Pt);
          if (el.rotate) shapeOptions.rotate = el.rotate;
          if (el.link) {
            const linkOption = getLinkOption(el.link, slideNumbers);
            if (linkOption) shapeOptions.hyperlink = linkOption;
          }

          pptxSlide.addShape('custGeom' as pptxgen.ShapeType, shapeOptions);
        }

        // Shape text overlay
        if (el.text) {
          const textProps = formatHTML(el.text.content, ratioPx2Pt, slideNumbers);
          const textOptions: pptxgen.TextPropsOptions = {
            x: el.left / ratioPx2Inch,
            y: el.top / ratioPx2Inch,
            w: el.width / ratioPx2Inch,
            h: el.height / ratioPx2Inch,
            fontSize: DEFAULT_FONT_SIZE / ratioPx2Pt,
            fontFace: DEFAULT_FONT_FAMILY,
            color: '#000000',
            paraSpaceBefore: 5 / ratioPx2Pt,
            valign: el.text.align,
          };
          if (el.rotate) textOptions.rotate = el.rotate;
          if (el.text.defaultColor) textOptions.color = formatColor(el.text.defaultColor).color;
          if (el.text.defaultFontName) textOptions.fontFace = el.text.defaultFontName;

          pptxSlide.addText(textProps, textOptions);
        }

        // Pattern overlay
        const patternData = el.pattern ? await dataFor(el.pattern, 'pattern') : undefined;
        if (patternData) {
          const patternOptions: pptxgen.ImageProps = {
            x: el.left / ratioPx2Inch,
            y: el.top / ratioPx2Inch,
            w: el.width / ratioPx2Inch,
            h: el.height / ratioPx2Inch,
          };
          patternOptions.data = patternData;

          if (el.flipH) patternOptions.flipH = el.flipH;
          if (el.flipV) patternOptions.flipV = el.flipV;
          if (el.rotate) patternOptions.rotate = el.rotate;
          if (el.link) {
            const linkOption = getLinkOption(el.link, slideNumbers);
            if (linkOption) patternOptions.hyperlink = linkOption;
          }
          pptxSlide.addImage(patternOptions);
        }
      }

      // ── LINE ──
      else if (el.type === 'line') {
        const path = getLineElementPath(el);
        const { minX, maxX, minY, maxY } = getElementRange(el);
        // Custom geometry points are relative to its bounding box, which need
        // not begin at the element origin (negative controls / offset endpoints).
        const points = formatPoints(toPoints(path), ratioPx2Inch, undefined, {
          x: minX - el.left,
          y: minY - el.top,
        });
        const c = formatColor(el.color);

        const lineOptions: pptxgen.ShapeProps = {
          x: minX / ratioPx2Inch,
          y: minY / ratioPx2Inch,
          w: (maxX - minX) / ratioPx2Inch,
          h: (maxY - minY) / ratioPx2Inch,
          line: {
            color: c.color,
            transparency: (1 - c.alpha) * 100,
            width: el.width / ratioPx2Pt,
            dashType: dashTypeMap[el.style] as 'solid' | 'dash' | 'sysDot',
            beginArrowType: el.points[0] ? 'arrow' : 'none',
            endArrowType: el.points[1] ? 'arrow' : 'none',
          },
          points,
        };
        if (el.shadow) lineOptions.shadow = getShadowOption(el.shadow, ratioPx2Pt);

        pptxSlide.addShape('custGeom' as pptxgen.ShapeType, lineOptions);
      }

      // ── CHART ──
      else if (el.type === 'chart') {
        const chartData = [];
        for (let i = 0; i < el.data.series.length; i++) {
          const item = el.data.series[i];
          chartData.push({
            name: `Series ${i + 1}`,
            labels: el.data.labels,
            values: item,
          });
        }

        let chartColors: string[] = [];
        if (el.themeColors.length === 10) {
          chartColors = el.themeColors.map((c) => formatColor(c).color);
        } else if (el.themeColors.length === 1) {
          chartColors = tinycolor(el.themeColors[0])
            .analogous(10)
            .map((c) => formatColor(c.toHexString()).color);
        } else {
          const len = el.themeColors.length;
          const supplement = tinycolor(el.themeColors[len - 1])
            .analogous(10 + 1 - len)
            .map((c) => c.toHexString());
          chartColors = [...el.themeColors.slice(0, len - 1), ...supplement].map(
            (c) => formatColor(c).color,
          );
        }

        const chartOptions: pptxgen.IChartOpts = {
          x: el.left / ratioPx2Inch,
          y: el.top / ratioPx2Inch,
          w: el.width / ratioPx2Inch,
          h: el.height / ratioPx2Inch,
          chartColors:
            el.chartType === 'pie' || el.chartType === 'ring'
              ? chartColors
              : chartColors.slice(0, el.data.series.length),
        };

        const textColor = formatColor(el.textColor || '#000000').color;
        chartOptions.catAxisLabelColor = textColor;
        chartOptions.valAxisLabelColor = textColor;

        const fontSize = 14 / ratioPx2Pt;
        chartOptions.catAxisLabelFontSize = fontSize;
        chartOptions.valAxisLabelFontSize = fontSize;

        if (el.fill || el.outline) {
          const plotArea: pptxgen.IChartPropsFillLine = {};
          if (el.fill) plotArea.fill = { color: formatColor(el.fill).color };
          if (el.outline) {
            plotArea.border = {
              pt: el.outline.width! / ratioPx2Pt,
              color: formatColor(el.outline.color!).color,
            };
          }
          chartOptions.plotArea = plotArea;
        }

        if (
          (el.data.series.length > 1 && el.chartType !== 'scatter') ||
          el.chartType === 'pie' ||
          el.chartType === 'ring'
        ) {
          chartOptions.showLegend = true;
          chartOptions.legendPos = 'b';
          chartOptions.legendColor = textColor;
          chartOptions.legendFontSize = fontSize;
        }

        let type = pptx.ChartType.bar;
        if (el.chartType === 'bar') {
          type = pptx.ChartType.bar;
          chartOptions.barDir = 'col';
          if (el.options?.stack) chartOptions.barGrouping = 'stacked';
        } else if (el.chartType === 'column') {
          type = pptx.ChartType.bar;
          chartOptions.barDir = 'bar';
          if (el.options?.stack) chartOptions.barGrouping = 'stacked';
        } else if (el.chartType === 'line') {
          type = pptx.ChartType.line;
          if (el.options?.lineSmooth) chartOptions.lineSmooth = true;
        } else if (el.chartType === 'area') {
          type = pptx.ChartType.area;
        } else if (el.chartType === 'radar') {
          type = pptx.ChartType.radar;
        } else if (el.chartType === 'scatter') {
          type = pptx.ChartType.scatter;
          chartOptions.lineSize = 0;
        } else if (el.chartType === 'pie') {
          type = pptx.ChartType.pie;
        } else if (el.chartType === 'ring') {
          type = pptx.ChartType.doughnut;
          chartOptions.holeSize = 60;
        }

        pptxSlide.addChart(type, chartData, chartOptions);
      }

      // ── TABLE ──
      else if (el.type === 'table') {
        const hiddenCells: string[] = [];
        for (let i = 0; i < el.data.length; i++) {
          const rowData = el.data[i];
          for (let j = 0; j < rowData.length; j++) {
            const cell = rowData[j];
            if (cell.colspan > 1 || cell.rowspan > 1) {
              for (let row = i; row < i + cell.rowspan; row++) {
                for (let col = row === i ? j + 1 : j; col < j + cell.colspan; col++) {
                  hiddenCells.push(`${row}_${col}`);
                }
              }
            }
          }
        }

        const tableData: pptxgen.TableRow[] = [];

        const theme = el.theme;
        let themeColor: FormatColor | null = null;
        let subThemeColors: FormatColor[] = [];
        if (theme) {
          themeColor = formatColor(theme.color);
          subThemeColors = getTableSubThemeColor(theme.color).map((item) => formatColor(item));
        }

        for (let i = 0; i < el.data.length; i++) {
          const row = el.data[i];
          const _row: pptxgen.TableCell[] = [];

          for (let j = 0; j < row.length; j++) {
            const cell = row[j];
            const cellOptions: pptxgen.TableCellProps = {
              colspan: cell.colspan,
              rowspan: cell.rowspan,
              bold: cell.style?.bold || false,
              italic: cell.style?.em || false,
              underline: { style: cell.style?.underline ? 'sng' : 'none' },
              align: cell.style?.align || 'left',
              valign: 'middle',
              fontFace: cell.style?.fontname || DEFAULT_FONT_FAMILY,
              fontSize: (cell.style?.fontsize ? parseInt(cell.style.fontsize) : 14) / ratioPx2Pt,
            };
            if (theme && themeColor) {
              let c: FormatColor;
              if (i % 2 === 0) c = subThemeColors[1];
              else c = subThemeColors[0];

              if (theme.rowHeader && i === 0) c = themeColor;
              else if (theme.rowFooter && i === el.data.length - 1) c = themeColor;
              else if (theme.colHeader && j === 0) c = themeColor;
              else if (theme.colFooter && j === row.length - 1) c = themeColor;

              cellOptions.fill = {
                color: c.color,
                transparency: (1 - c.alpha) * 100,
              };
            }
            if (cell.style?.backcolor) {
              const c = formatColor(cell.style.backcolor);
              cellOptions.fill = {
                color: c.color,
                transparency: (1 - c.alpha) * 100,
              };
            }
            if (cell.style?.color) cellOptions.color = formatColor(cell.style.color).color;

            if (!hiddenCells.includes(`${i}_${j}`)) {
              _row.push({ text: proseToPlainText(cell.text), options: cellOptions });
            }
          }
          if (_row.length) tableData.push(_row);
        }

        const tableOptions: pptxgen.TableProps = {
          x: el.left / ratioPx2Inch,
          y: el.top / ratioPx2Inch,
          w: el.width / ratioPx2Inch,
          h: el.height / ratioPx2Inch,
          colW: el.colWidths.map((item) => (el.width * item) / ratioPx2Inch),
        };
        if (el.theme) tableOptions.fill = { color: '#ffffff' };
        if (el.outline?.width && el.outline?.color) {
          tableOptions.border = {
            type: el.outline.style === 'solid' ? 'solid' : 'dash',
            pt: el.outline.width / ratioPx2Pt,
            color: formatColor(el.outline.color).color,
          };
        }

        pptxSlide.addTable(tableData, tableOptions);
      }

      // ── LATEX ──
      else if (el.type === 'latex') {
        // Try native OMML formula first (editable in PowerPoint)
        // Estimate line count from \\ line breaks to compute a fitting font size.
        // Formula rendered height ≈ lines * 1.5 * fontSize, so fontSize ≈ boxHeight / (lines * 1.5)
        const lineBreaks = (el.latex?.match(/\\\\/g) || []).length;
        const lines = lineBreaks + 1;
        const boxHeightPt = el.height / ratioPx2Pt;
        const fontSize = Math.round(boxHeightPt / (lines * 3));
        const omml = el.latex ? latexToOmml(el.latex, fontSize) : null;

        if (omml) {
          pptxSlide.addFormula({
            omml,
            x: el.left / ratioPx2Inch,
            y: el.top / ratioPx2Inch,
            w: el.width / ratioPx2Inch,
            h: el.height / ratioPx2Inch,
            fontSize,
            align: el.align,
          });
        } else if (el.path) {
          // Fallback: render as SVG image (non-editable)
          const range = getSvgPathRange(el.path);
          const sw = el.strokeWidth || 0;
          const vbX = range.minX - sw;
          const vbY = range.minY - sw;
          const vbW = range.maxX - range.minX + sw * 2;
          const vbH = range.maxY - range.minY + sw * 2;

          const base64SVG = svgDataUri(
            {
              width: el.width,
              height: el.height,
              viewBox: `${vbX} ${vbY} ${vbW} ${vbH}`,
              stroke: el.color || '#000000',
              'stroke-width': sw,
              fill: 'none',
              'stroke-linecap': 'round',
              'stroke-linejoin': 'round',
            },
            { d: el.path },
          );

          const latexOptions: pptxgen.ImageProps = {
            data: base64SVG,
            x: el.left / ratioPx2Inch,
            y: el.top / ratioPx2Inch,
            w: el.width / ratioPx2Inch,
            h: el.height / ratioPx2Inch,
          };
          if (el.link) {
            const linkOption = getLinkOption(el.link, slideNumbers);
            if (linkOption) latexOptions.hyperlink = linkOption;
          }

          pptxSlide.addImage(latexOptions);
        }
      }

      // ── VIDEO / AUDIO ──
      else if (el.type === 'video' || el.type === 'audio') {
        const sourceRef =
          el.type === 'video' && !isConcreteMediaAddress(el.src) ? (el.mediaRef ?? el.src) : el.src;
        const resolvedSrc = await sourceFor(
          sourceRef,
          el.type,
          el.type === 'video' ? el : undefined,
        );
        if (!resolvedSrc) continue;

        try {
          const base64 = await readAsset(resolvedSrc);
          if (!base64) continue;

          const mediaOptions: pptxgen.MediaProps = {
            x: el.left / ratioPx2Inch,
            y: el.top / ratioPx2Inch,
            w: el.width / ratioPx2Inch,
            h: el.height / ratioPx2Inch,
            data: base64,
            type: el.type,
          };

          const sourceExtension = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(resolvedSrc)?.[1];
          const elementExtension = el.ext && /^[a-z0-9]+$/i.test(el.ext) ? el.ext : undefined;
          const mimeType = /^data:([^;,]+)/i.exec(base64)?.[1].toLowerCase();
          mediaOptions.extn =
            sourceExtension ??
            elementExtension ??
            (mimeType && mediaExtensionsByType.get(mimeType)) ??
            (el.type === 'video' ? 'mp4' : 'mp3');

          // Generate cover image for video
          if (el.type === 'video') {
            let coverBase64: string | undefined;

            coverBase64 = await dataFor(el.poster, 'poster', el);
            if (!coverBase64 && options.captureVideoPoster) {
              try {
                coverBase64 = await options.captureVideoPoster(resolvedSrc, el.width, el.height);
              } catch {
                // The writer has its own default poster.
              }
            }

            if (coverBase64) mediaOptions.cover = coverBase64;
          }

          pptxSlide.addMedia(mediaOptions);
        } catch (err) {
          onWarning?.(`Failed to embed ${el.type} element:`, err);
        }
      }
    }
  }

  return (await pptx.write({ outputType: 'blob' })) as Blob;
}

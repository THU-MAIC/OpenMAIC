import type pptxgen from 'pptxgenjs';
import tinycolor from 'tinycolor2';
import type { Slide } from '@openmaic/dsl';
import type { ScenePlaceholder } from './pptx-types.js';

// ── Placeholder rendering ──

const FALLBACK_THEME = {
  backgroundColor: '#ffffff',
  fontColor: '#333333',
  fontName: 'Microsoft YaHei',
  accent: '#5b6cf9',
};

export interface PlaceholderStyle {
  backgroundColor: string;
  fontColor: string;
  fontName: string;
  accent: string;
}

function opaqueHex(color: string | undefined, fallback: string): string {
  const c = tinycolor(color || '');
  return c.isValid() && c.getAlpha() > 0 ? c.setAlpha(1).toHexString() : fallback;
}

/** Placeholder colors and font, taken from the deck's first slide theme. */
export function placeholderStyleFor(slides: readonly Slide[]): PlaceholderStyle {
  const theme = slides[0]?.theme;
  return {
    backgroundColor: opaqueHex(theme?.backgroundColor, FALLBACK_THEME.backgroundColor),
    fontColor: opaqueHex(theme?.fontColor, FALLBACK_THEME.fontColor),
    fontName: theme?.fontName || FALLBACK_THEME.fontName,
    accent: opaqueHex(theme?.themeColors?.[0], FALLBACK_THEME.accent),
  };
}

/** QR code edge length on the 1000px design canvas (about a fifth of the width). */
const QR_SIZE = 210;

type Bounds = { x: number; y: number; w: number; h: number };

/**
 * Make an area clickable with a top-most, text-less, invisible shape that
 * carries the link. Viewers differ in which part of a link they honour: WPS
 * ignores a link on a shape covered by a text box and advances the slideshow
 * instead, but follows one on an uncovered shape. So every link is also put on
 * a hotspot drawn after (above) the visible element. The fill is transparent
 * rather than absent because some viewers only hit-test the outline of a shape
 * without fill; the outline is transparent too.
 */
function addLinkHotspot(
  pptxSlide: pptxgen.Slide,
  bounds: Bounds,
  hyperlink: pptxgen.HyperlinkProps,
): void {
  pptxSlide.addShape('rect' as pptxgen.ShapeType, {
    ...bounds,
    fill: { color: '#ffffff', transparency: 100 },
    line: { color: '#ffffff', transparency: 100 },
    hyperlink,
  });
}

/**
 * Draw a placeholder card on an empty PPTX slide. Coordinates are designed on
 * a 1000px-wide canvas and scaled to the deck's viewport, like slide elements.
 *
 * Left column: type label, title, description, quiz summary, and at the bottom
 * the "Open online" button and the offline link. Right column (when the scene
 * has an online link): the QR code and the URL under it. The QR code
 * is always dark on white whatever the theme, so phones can scan it.
 */
export function renderScenePlaceholder(
  pptxSlide: pptxgen.Slide,
  placeholder: ScenePlaceholder,
  style: PlaceholderStyle,
  viewport: { viewportSize: number; viewportRatio: number },
  ratios: { ratioPx2Inch: number; ratioPx2Pt: number },
  qrDataUrl?: string,
): void {
  const { viewportSize, viewportRatio } = viewport;
  const { ratioPx2Inch, ratioPx2Pt } = ratios;
  const u = viewportSize / 1000;
  const height = viewportSize * viewportRatio;
  const inch = (px: number) => px / ratioPx2Inch;
  const pt = (px: number) => px / ratioPx2Pt;
  const left = 80 * u;
  const online = placeholder.online;
  const qrLeft = viewportSize - (80 + QR_SIZE) * u;
  const width = online ? qrLeft - left - 40 * u : viewportSize - 160 * u;
  const actionsTop = height - 130 * u;
  const font = { fontFace: style.fontName, color: style.fontColor };

  pptxSlide.background = { color: style.backgroundColor };

  // Accent bar + scene-type label
  pptxSlide.addShape('rect' as pptxgen.ShapeType, {
    x: inch(left),
    y: inch(92 * u),
    w: inch(6 * u),
    h: inch(26 * u),
    fill: { color: style.accent },
    line: { type: 'none' },
  });
  pptxSlide.addText(placeholder.typeLabel, {
    x: inch(left + 16 * u),
    y: inch(88 * u),
    w: inch(width - 16 * u),
    h: inch(34 * u),
    fontFace: style.fontName,
    color: style.accent,
    fontSize: pt(20 * u),
    bold: true,
    margin: 0,
    valign: 'middle',
  });

  pptxSlide.addText(placeholder.title, {
    ...font,
    x: inch(left),
    y: inch(132 * u),
    w: inch(width),
    h: inch(96 * u),
    fontSize: pt(36 * u),
    bold: true,
    margin: 0,
    valign: 'top',
    fit: 'shrink',
  });

  pptxSlide.addText(placeholder.description, {
    ...font,
    x: inch(left),
    y: inch(238 * u),
    w: inch(width),
    h: inch(56 * u),
    fontSize: pt(18 * u),
    margin: 0,
    valign: 'top',
    transparency: 20,
  });

  // A slide with a lead line (PBL: goal, milestone count, milestones) packs
  // its summary tighter so four list items still fit above the button.
  const compact = !!placeholder.lead;
  const listFontSize = compact ? 15 : 16;
  let y = (compact ? 288 : 300) * u;
  if (placeholder.lead) {
    pptxSlide.addText(placeholder.lead, {
      ...font,
      x: inch(left),
      y: inch(y),
      w: inch(width),
      h: inch(22 * u),
      fontSize: pt(15 * u),
      margin: 0,
      valign: 'middle',
    });
    y += 24 * u;
  }
  if (placeholder.meta) {
    pptxSlide.addText(placeholder.meta, {
      ...font,
      x: inch(left),
      y: inch(y),
      w: inch(width),
      h: inch((compact ? 22 : 30) * u),
      fontSize: pt((compact ? 16 : 18) * u),
      bold: true,
      margin: 0,
      valign: 'middle',
    });
    y += (compact ? 26 : 38) * u;
  }

  if (placeholder.items?.length) {
    // Numbers are written into the text: auto-numbered bullets restart on
    // every paragraph in some viewers.
    const items = placeholder.items;
    pptxSlide.addText(
      items.map((text, i) => ({
        text: text === '…' ? text : `${i + 1}. ${text}`,
        options: { breakLine: i < items.length - 1 },
      })),
      {
        ...font,
        x: inch(left),
        y: inch(y),
        w: inch(width),
        h: inch(Math.max(actionsTop - y - (compact ? 6 : 12) * u, 30 * u)),
        fontSize: pt(listFontSize * u),
        margin: 0,
        valign: 'top',
        paraSpaceBefore: pt((compact ? 2 : 4) * u),
        fit: 'shrink',
      },
    );
  }

  if (online) {
    const button = { x: inch(left), y: inch(actionsTop), w: inch(260 * u), h: inch(52 * u) };
    const hyperlink = { url: online.url, tooltip: online.url };
    // The shape and the text run carry the link for viewers that honour
    // them; the hotspot added last makes the whole button clickable in all.
    pptxSlide.addShape('roundRect' as pptxgen.ShapeType, {
      ...button,
      fill: { color: style.accent },
      line: { type: 'none' },
      rectRadius: inch(10 * u),
      hyperlink,
    });
    pptxSlide.addText(
      [
        {
          text: online.label,
          options: {
            hyperlink,
            color: '#ffffff',
            bold: true,
            underline: { style: 'none' },
            fontFace: style.fontName,
          },
        },
      ],
      { ...button, fontSize: pt(20 * u), align: 'center', valign: 'middle', margin: 0 },
    );
    addLinkHotspot(pptxSlide, button, hyperlink);

    if (qrDataUrl) {
      // No hyperlink on the image: pptxgenjs does not XML-escape image link
      // targets, and the button already carries the link.
      pptxSlide.addImage({
        data: qrDataUrl,
        x: inch(qrLeft),
        y: inch(132 * u),
        w: inch(QR_SIZE * u),
        h: inch(QR_SIZE * u),
      });
    }
    const urlText = {
      x: inch(qrLeft),
      y: inch((132 + QR_SIZE + 8) * u),
      w: inch(QR_SIZE * u),
      h: inch(48 * u),
    };
    pptxSlide.addText([{ text: online.url, options: { hyperlink, color: style.fontColor } }], {
      ...urlText,
      fontFace: style.fontName,
      fontSize: pt(10 * u),
      // Left-aligned: the URL is one long word, which some renderers centre
      // as if it were unbroken and so push off to the left.
      align: 'left',
      valign: 'top',
      margin: 0,
    });
    // One hotspot over the QR code and the URL under it.
    addLinkHotspot(
      pptxSlide,
      qrDataUrl
        ? {
            x: inch(qrLeft),
            y: inch(132 * u),
            w: urlText.w,
            h: urlText.y + urlText.h - inch(132 * u),
          }
        : urlText,
      hyperlink,
    );
  }

  if (placeholder.offline) {
    const offline = placeholder.offline;
    const hyperlink = { url: offline.target, tooltip: offline.path };
    const line = {
      x: inch(left),
      y: inch(online ? actionsTop + 62 * u : actionsTop),
      w: inch(width),
      h: inch(28 * u),
    };
    pptxSlide.addText(
      [
        {
          text: offline.label,
          options: { hyperlink, color: style.accent, bold: true, fontFace: style.fontName },
        },
        { text: ` · ${offline.hint}`, options: { color: style.fontColor } },
      ],
      {
        ...line,
        fontFace: style.fontName,
        fontSize: pt(14 * u),
        margin: 0,
        valign: 'middle',
      },
    );
    addLinkHotspot(pptxSlide, line, hyperlink);
  }
}

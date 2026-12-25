/**
 * Text serializer — maps TextBody to HTML for pptxtojson `content` (Shape.content / Text.content).
 * Migration of pptx-renderer `TextRenderer.renderTextBody`: same inheritance and merge logic;
 * output is an HTML string instead of a DOM container. See textSerializer.md (this folder).
 */

import katex from 'katex';
import { safeKatexOptions } from '@openmaic/dsl';
import type { RenderContext } from './RenderContext';
import type { TextBody, TextParagraph, TextRun } from '../model/nodes/ShapeNode';
import type { PlaceholderInfo } from '../model/nodes/BaseNode';
import { SafeXmlNode } from '../parser/XmlParser';
import { resolveColor, resolveColorToCss } from './StyleResolver';
import { ommlToLatexJs } from '../utils/ommlToLatex';
import { emuToPx, pctToDecimal, angleToDeg } from '../parser/units';
import { isAllowedExternalUrl } from '../utils/urlSafety';
import { isSymbolFont, mapRunSymbols, symbolFontCharToUnicode } from '../utils/symbolFonts';

// ---------------------------------------------------------------------------
// Style Inheritance Helpers
// ---------------------------------------------------------------------------

/**
 * Find paragraph properties at a specific indent level from a list style node.
 * Tries lvl{n}pPr (where n = level + 1), then falls back to defPPr.
 */
function findStyleAtLevel(styleNode: SafeXmlNode | undefined, level: number): SafeXmlNode {
  if (!styleNode || !styleNode.exists()) {
    return new SafeXmlNode(null);
  }
  // Try level-specific style (lvl1pPr, lvl2pPr, etc.)
  const lvlNode = styleNode.child(`lvl${level + 1}pPr`);
  if (lvlNode.exists()) return lvlNode;
  // Fall back to default
  return styleNode.child('defPPr');
}

/**
 * Determine the placeholder category for style inheritance.
 * Returns 'title', 'body', or 'other'.
 */
function getPlaceholderCategory(
  placeholder: PlaceholderInfo | undefined,
): 'title' | 'body' | 'other' {
  if (!placeholder) return 'other';
  const t = placeholder.type;
  if (t === 'title' || t === 'ctrTitle') return 'title';
  if (
    t === 'body' ||
    t === 'subTitle' ||
    t === 'obj' ||
    t === 'dt' ||
    t === 'ftr' ||
    t === 'sldNum' ||
    !t
  ) {
    return 'body';
  }
  return 'other';
}

/**
 * Find a placeholder node in a list by matching type and/or idx.
 */
export function findPlaceholderNode(
  placeholders: SafeXmlNode[],
  info: PlaceholderInfo,
): SafeXmlNode | undefined {
  for (const ph of placeholders) {
    // Navigate to the ph element to read its attributes
    let phEl: SafeXmlNode | undefined;
    const nvSpPr = ph.child('nvSpPr');
    if (nvSpPr.exists()) {
      phEl = nvSpPr.child('nvPr').child('ph');
    }
    if (!phEl || !phEl.exists()) {
      const nvPicPr = ph.child('nvPicPr');
      if (nvPicPr.exists()) {
        phEl = nvPicPr.child('nvPr').child('ph');
      }
    }
    if (!phEl || !phEl.exists()) continue;

    const phType = phEl.attr('type');
    const phIdx = phEl.numAttr('idx');

    // Match by idx first (most specific), then by type
    if (info.idx !== undefined && phIdx === info.idx) return ph;
    if (info.type && phType === info.type) return ph;
  }
  return undefined;
}

/**
 * Extract lstStyle from a placeholder shape node.
 */
function getPlaceholderLstStyle(phNode: SafeXmlNode): SafeXmlNode | undefined {
  const txBody = phNode.child('txBody');
  if (!txBody.exists()) return undefined;
  const lstStyle = txBody.child('lstStyle');
  return lstStyle.exists() ? lstStyle : undefined;
}

/**
 * Merge a source paragraph property node onto a target style object.
 * Later calls override earlier values (higher priority wins).
 */
interface MergedParagraphStyle {
  hangingPunctuation?: boolean;
  align?: string;
  marginLeft?: number;
  textIndent?: number;
  lineHeight?: string;
  /** True when lineHeight comes from spcPts (absolute pt value). For CJK fonts, CSS line-height
   *  with absolute values may not produce exact spacing because the font's content area can exceed
   *  the line-height. When true, we use block-level line wrappers instead of <br> for line breaks. */
  lineHeightAbsolute?: boolean;
  spaceBefore?: number;
  spaceBeforePct?: number; // percentage of font size (0-1 range)
  spaceAfter?: number;
  spaceAfterPct?: number; // percentage of font size (0-1 range)
  bulletChar?: string;
  bulletFont?: string;
  bulletAutoNum?: string;
  bulletNone?: boolean;
  /** buSzPct: bullet size as percentage of font size (e.g. 73000 → 0.73). */
  bulletSizePct?: number;
  /** When set, bullet color is taken from this OOXML buClr node (a:buClr with srgbClr/schemeClr child). */
  bulletColorNode?: SafeXmlNode;
  defRPrs?: SafeXmlNode[];
  /** Custom tab stop positions (a:tabLst/a:tab@pos) in px, measured from the text frame's
   *  left inset, sorted ascending. PowerPoint uses these to align tabbed text (e.g. list
   *  items / titles positioned to the right of an icon). Without them we fall back to the
   *  OOXML default 96px tab grid, which pushes tabbed text far past its intended column. */
  tabStopsPx?: number[];
  defaultTabSizePx?: number;
}

function buildMergedParagraphStyle(
  textBody: TextBody,
  paragraph: TextParagraph,
  category: 'title' | 'body' | 'other',
  placeholder: PlaceholderInfo | undefined,
  ctx: RenderContext,
): MergedParagraphStyle {
  const merged: MergedParagraphStyle = {};
  const level = paragraph.level;

  // Level 1: master defaultTextStyle
  mergeParagraphProps(merged, findStyleAtLevel(ctx.master.defaultTextStyle, level));

  // Level 2: master text styles by category
  const masterTextStyle =
    category === 'title'
      ? ctx.master.textStyles.titleStyle
      : category === 'body'
        ? ctx.master.textStyles.bodyStyle
        : ctx.master.textStyles.otherStyle;
  mergeParagraphProps(merged, findStyleAtLevel(masterTextStyle, level));

  // Level 3: master placeholder lstStyle
  if (placeholder) {
    const masterPh = findPlaceholderNode(ctx.master.placeholders, placeholder);
    if (masterPh) {
      const lstStyle = getPlaceholderLstStyle(masterPh);
      mergeParagraphProps(merged, findStyleAtLevel(lstStyle, level));
    }
  }

  // Level 4: layout placeholder lstStyle
  if (placeholder) {
    const layoutPh = findPlaceholderNode(
      ctx.layout.placeholders.map((e) => e.node),
      placeholder,
    );
    if (layoutPh) {
      const lstStyle = getPlaceholderLstStyle(layoutPh);
      mergeParagraphProps(merged, findStyleAtLevel(lstStyle, level));
    }
  }

  // Level 5: shape lstStyle
  mergeParagraphProps(merged, findStyleAtLevel(textBody.listStyle, level));

  // Level 6: paragraph pPr
  if (paragraph.properties) {
    mergeParagraphProps(merged, paragraph.properties);
  }

  return merged;
}

function mergeParagraphProps(target: MergedParagraphStyle, pPr: SafeXmlNode): void {
  if (!pPr.exists()) return;
  const hangingPunct = pPr.attr('hangingPunct');
  if (hangingPunct !== undefined) {
    target.hangingPunctuation = hangingPunct === '1' || hangingPunct === 'true';
  }

  const defaultTabSize = pPr.numAttr('defTabSz');
  if (defaultTabSize !== undefined && defaultTabSize > 0) {
    target.defaultTabSizePx = emuToPx(defaultTabSize);
  }

  const algn = pPr.attr('algn');
  if (algn) target.align = algn;

  const marL = pPr.numAttr('marL');
  if (marL !== undefined) target.marginLeft = emuToPx(marL);

  const indent = pPr.numAttr('indent');
  if (indent !== undefined) target.textIndent = emuToPx(indent);

  // Custom tab stops (a:tabLst). A more specific level fully replaces the list —
  // OOXML tabLst is not additive across inheritance levels.
  const tabLst = pPr.child('tabLst');
  if (tabLst.exists()) {
    const stops = tabLst
      .children('tab')
      .map((t) => t.numAttr('pos'))
      .filter((p): p is number => p !== undefined)
      .map((p) => emuToPx(p))
      .sort((a, b) => a - b);
    if (stops.length > 0) target.tabStopsPx = stops;
  }

  // Line spacing
  // OOXML spcPct: 100000 = "single spacing" = 1.0× the font's line height.
  // IMPORTANT: We must use UNITLESS CSS line-height values (e.g., 1.0, 1.2)
  // instead of percentages (e.g., 100%, 120%). CSS percentage line-height is
  // computed once against the element's own font-size and inherited as a FIXED
  // pixel value — so a parent div with line-height:120% and font-size:16px
  // inherits 19.2px to ALL children, even those with font-size:80pt.
  // Unitless values are inherited as-is and each child recomputes against its
  // own font-size.
  const lnSpc = pPr.child('lnSpc');
  if (lnSpc.exists()) {
    const spcPct = lnSpc.child('spcPct');
    if (spcPct.exists()) {
      const val = spcPct.numAttr('val');
      if (val !== undefined) {
        // OOXML 100000 → CSS unitless 1.0; OOXML 120000 → CSS 1.2
        target.lineHeight = `${parseFloat((val / 100000).toFixed(4))}`;
        // Reset the absolute flag: a spcPct override at a more specific level
        // must not leave a stale `lineHeightAbsolute=true` from an inherited
        // spcPts, otherwise the line wrapper would emit `height: 1.0` (no unit).
        target.lineHeightAbsolute = false;
      }
    }
    const spcPts = lnSpc.child('spcPts');
    if (spcPts.exists()) {
      const val = spcPts.numAttr('val');
      if (val !== undefined) {
        target.lineHeight = `${val / 100}pt`;
        target.lineHeightAbsolute = true;
      }
    }
  }

  // Space before
  const spcBef = pPr.child('spcBef');
  if (spcBef.exists()) {
    const spcPts = spcBef.child('spcPts');
    if (spcPts.exists()) {
      const val = spcPts.numAttr('val');
      if (val !== undefined) target.spaceBefore = val / 100;
    }
    const spcPct = spcBef.child('spcPct');
    if (spcPct.exists()) {
      const val = spcPct.numAttr('val');
      if (val !== undefined) target.spaceBeforePct = val / 100000; // store as ratio
    }
  }

  // Space after
  const spcAft = pPr.child('spcAft');
  if (spcAft.exists()) {
    const spcPts = spcAft.child('spcPts');
    if (spcPts.exists()) {
      const val = spcPts.numAttr('val');
      if (val !== undefined) target.spaceAfter = val / 100;
    }
    const spcPct = spcAft.child('spcPct');
    if (spcPct.exists()) {
      const val = spcPct.numAttr('val');
      if (val !== undefined) target.spaceAfterPct = val / 100000; // store as ratio
    }
  }

  // Bullets
  const buChar = pPr.child('buChar');
  if (buChar.exists()) {
    target.bulletChar = buChar.attr('char') || '';
    target.bulletNone = false;
  }
  const buAutoNum = pPr.child('buAutoNum');
  if (buAutoNum.exists()) {
    target.bulletAutoNum = buAutoNum.attr('type') || 'arabicPeriod';
    target.bulletNone = false;
  }
  const buNone = pPr.child('buNone');
  if (buNone.exists()) {
    target.bulletNone = true;
    target.bulletChar = undefined;
    target.bulletAutoNum = undefined;
  }
  const buFont = pPr.child('buFont');
  if (buFont.exists()) {
    target.bulletFont = buFont.attr('typeface');
  }
  const buSzPct = pPr.child('buSzPct');
  if (buSzPct.exists()) {
    const val = buSzPct.numAttr('val');
    if (val !== undefined) target.bulletSizePct = val / 100000;
  }
  // Explicit bullet color (a:buClr); when present overrides defRPr for bullet color
  const buClr = pPr.child('buClr');
  if (buClr.exists()) {
    target.bulletColorNode = buClr;
  }

  // Default run properties — accumulate across all inheritance levels so that
  // an empty <a:defRPr/> at a lower level doesn't discard the sz/color set by
  // a higher level (e.g. master titleStyle sz="4400").
  const defRPr = pPr.child('defRPr');
  if (defRPr.exists()) {
    if (!target.defRPrs) target.defRPrs = [];
    target.defRPrs.push(defRPr);
  }
}

// ---------------------------------------------------------------------------
// Run Style Resolution
// ---------------------------------------------------------------------------

interface MergedRunStyle {
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  color?: string;
  fontFamily?: string;
  hlinkClick?: string;
  hyperlinkColor?: 'tx' | 'hlink';
  /** Character spacing (tracking) in points — from a:spc @val (hundredths of pt). */
  letterSpacingPt?: number;
  /** Kerning: minimum font size (pt) for kerning; 0 = always kern. */
  kern?: number;
  /** Text capitalization: "all" = ALL CAPS, "small" = SMALL CAPS, "none" = normal. */
  cap?: string;
  /** Baseline shift in percentage (positive = superscript, negative = subscript). */
  baseline?: number;
  /** When true, text fill is transparent (a:noFill on rPr). */
  textNoFill?: boolean;
  /** Text outline width in px (from a:ln on rPr). */
  textOutlineWidth?: number;
  /** Text outline CSS color (solid fill on ln). */
  textOutlineColor?: string;
  /** Text outline CSS gradient (gradient fill on ln) — used as mask-image for fade effect. */
  textOutlineGradientCss?: string;
  /** CSS text-shadow string from a:rPr > a:effectLst > a:outerShdw. */
  textShadowCss?: string;
}

/**
 * Compute CSS text-shadow from <a:effectLst><a:outerShdw> inside a rPr. PPT
 * cover titles routinely use this for the soft drop shadow under big chapter
 * text. Mirrors shapeSerializer.resolveShapeShadow but emits in px for
 * text-shadow rather than the shape Shadow record.
 */
function resolveTextShadowCss(rPr: SafeXmlNode, ctx: RenderContext): string | undefined {
  const effectLst = rPr.child('effectLst');
  if (!effectLst.exists()) return undefined;
  const shd = effectLst.child('outerShdw');
  if (!shd.exists()) return undefined;
  const dir = shd.numAttr('dir') ?? 0;
  const dist = shd.numAttr('dist') ?? 0;
  const blurRad = shd.numAttr('blurRad') ?? 0;
  const dirDeg = dir / 60000;
  const distPx = emuToPx(dist);
  const blurPx = emuToPx(blurRad);
  const x = distPx * Math.cos((dirDeg * Math.PI) / 180);
  const y = distPx * Math.sin((dirDeg * Math.PI) / 180);
  let color = 'rgba(0,0,0,0.4)';
  const { color: shdColor, alpha: shdAlpha } = resolveColor(shd, ctx);
  if (shdColor) {
    const hex = shdColor.startsWith('#') ? shdColor : `#${shdColor}`;
    const { r, g, b } = hexToRgbInternal(hex);
    color = `rgba(${r},${g},${b},${shdAlpha.toFixed(3)})`;
  }
  return `${x.toFixed(2)}px ${y.toFixed(2)}px ${blurPx.toFixed(2)}px ${color}`;
}

function mergeRunProps(target: MergedRunStyle, rPr: SafeXmlNode, ctx: RenderContext): void {
  if (!rPr.exists()) return;

  const sz = rPr.numAttr('sz');
  if (sz !== undefined) target.fontSize = sz / 100; // hundredths of point -> pt

  const b = rPr.attr('b');
  if (b !== undefined) target.bold = b === '1' || b === 'true';

  const i = rPr.attr('i');
  if (i !== undefined) target.italic = i === '1' || i === 'true';

  const u = rPr.attr('u');
  if (u !== undefined && u !== 'none') target.underline = true;
  if (u === 'none') target.underline = false;

  const strike = rPr.attr('strike');
  if (strike !== undefined && strike !== 'noStrike') target.strikethrough = true;
  if (strike === 'noStrike') target.strikethrough = false;

  // Color from solidFill / gradFill / noFill child.
  // These three fills exclude each other in OOXML. Once a later rPr level
  // declares one of them, the state inherited for the other two has to be
  // cleared. Otherwise a noFill on the master and a solidFill on the slide give
  // `color:#FFF;color:transparent;`: the browser takes the latter and the text
  // is invisible.
  const solidFill = rPr.child('solidFill');
  if (solidFill.exists()) {
    const { color, alpha } = resolveColor(solidFill, ctx);
    const hex = color.startsWith('#') ? color : `#${color}`;
    if (alpha < 1) {
      const { r, g, b: bl } = hexToRgbInternal(hex);
      target.color = `rgba(${r},${g},${bl},${alpha.toFixed(3)})`;
    } else {
      target.color = hex;
    }
    target.textNoFill = undefined;
  }
  const gradFill = rPr.child('gradFill');
  if (gradFill.exists()) {
    const color = resolveGradientTextColor(gradFill, ctx);
    if (color) {
      target.color = color;
      target.textNoFill = undefined;
    }
  }

  // Font family
  const latin = rPr.child('latin');
  if (latin.exists()) {
    const typeface = latin.attr('typeface');
    if (typeface) {
      target.fontFamily = resolveThemeFont(typeface, ctx);
    }
  }
  if (!target.fontFamily) {
    const ea = rPr.child('ea');
    if (ea.exists()) {
      const typeface = ea.attr('typeface');
      if (typeface) {
        target.fontFamily = resolveThemeFont(typeface, ctx);
      }
    }
  }
  if (!target.fontFamily) {
    const cs = rPr.child('cs');
    if (cs.exists()) {
      const typeface = cs.attr('typeface');
      if (typeface) {
        target.fontFamily = resolveThemeFont(typeface, ctx);
      }
    }
  }

  // Hyperlink
  const hlinkClick = rPr.child('hlinkClick');
  if (hlinkClick.exists()) {
    // Office's hyperlink color override belongs to the hyperlink, not rPr fill.
    target.hyperlinkColor = 'hlink';
    for (const ext of hlinkClick.child('extLst').children('ext')) {
      const color = ext.child('hlinkClr');
      if (
        color.rawElement?.namespaceURI !==
        'http://schemas.microsoft.com/office/drawing/2018/hyperlinkcolor'
      )
        continue;
      const value = color.attr('val');
      if (value === 'tx' || value === 'hlink') target.hyperlinkColor = value;
    }
    // The actual URL is in the slide rels, referenced by r:id
    // Relationship prefixes are arbitrary (e.g. ns1:id); resolve by namespace.
    const rId =
      hlinkClick.rawElement?.getAttributeNS(
        'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
        'id',
      ) ||
      hlinkClick.attr('id') ||
      hlinkClick.attr('r:id');
    if (rId) {
      const rel = ctx.slide.rels.get(rId);
      if (rel && rel.targetMode === 'External' && isAllowedExternalUrl(rel.target)) {
        target.hlinkClick = rel.target;
      }
    }
  }

  // Character spacing (compact/tracking): rPr@spc in hundredths of a point
  const spc = rPr.numAttr('spc');
  if (spc !== undefined) target.letterSpacingPt = spc / 100;

  // Kerning: rPr@kern = minimum font size (hundredths of pt) to apply kerning; 0 = always
  const kern = rPr.numAttr('kern');
  if (kern !== undefined) target.kern = kern / 100;

  // Text capitalization: cap="all" (ALL CAPS) or cap="small" (SMALL CAPS)
  const cap = rPr.attr('cap');
  if (cap !== undefined) target.cap = cap;

  // Baseline shift: positive = superscript, negative = subscript (in 1000ths of percent)
  const baseline = rPr.numAttr('baseline');
  if (baseline !== undefined) target.baseline = baseline;

  // Text noFill: a:noFill on rPr makes text interior transparent.
  // It excludes solidFill/gradFill: an explicit noFill has to clear the color
  // inherited from above, or the output is `color:#xxx;color:transparent;`.
  if (rPr.child('noFill').exists()) {
    target.textNoFill = true;
    target.color = undefined;
  }

  // Text outline: a:ln on rPr defines text stroke/outline
  const ln = rPr.child('ln');
  if (ln.exists() && !ln.child('noFill').exists()) {
    const lnW = ln.numAttr('w');
    target.textOutlineWidth = lnW ? emuToPx(lnW) : 0.75; // default ~0.75px
    // Solid fill on outline
    const lnSolid = ln.child('solidFill');
    if (lnSolid.exists()) {
      const { color: c, alpha: a } = resolveColor(lnSolid, ctx);
      target.textOutlineColor = colorToCssLocal(c, a);
    }
    // Gradient fill on outline — build CSS gradient for mask effect
    const lnGrad = ln.child('gradFill');
    if (lnGrad.exists()) {
      target.textOutlineGradientCss = resolveGradientForText(lnGrad, ctx);
    }
  }

  // Run-level drop shadow (a:effectLst > a:outerShdw on rPr). Cover-title
  // decks rely on this for the soft halo under big chapter text — without it
  // the title looks flat versus the original PPT render.
  const textShadow = resolveTextShadowCss(rPr, ctx);
  if (textShadow) target.textShadowCss = textShadow;
}

/**
 * Resolve theme font placeholder references like "+mj-lt" or "+mn-lt".
 * For the EA (East Asian) slot we fall back to the theme's Hans script row
 * when the explicit `ea` typeface is empty — Office decks routinely leave
 * `<a:ea typeface=""/>` blank and rely on `<a:font script="Hans" .../>` to
 * pick a Chinese face. Without that fallback the literal "+mj-ea" passes
 * through unchanged and the browser substitutes a default sans, which then
 * faux-bolds and visibly mismatches the deck's intended Songti rendering.
 */
function resolveThemeFont(typeface: string, ctx: RenderContext): string {
  if (typeface === '+mj-lt' || typeface === '+mj-ea' || typeface === '+mj-cs') {
    const key = typeface.slice(4) as 'lt' | 'ea' | 'cs';
    const mapping: Record<string, 'latin' | 'ea' | 'cs'> = { lt: 'latin', ea: 'ea', cs: 'cs' };
    const slot = mapping[key] || 'latin';
    const direct = ctx.theme.majorFont[slot];
    if (direct) return direct;
    if (key === 'ea' && ctx.theme.majorFont.hans) return ctx.theme.majorFont.hans;
    return typeface;
  }
  if (typeface === '+mn-lt' || typeface === '+mn-ea' || typeface === '+mn-cs') {
    const key = typeface.slice(4) as 'lt' | 'ea' | 'cs';
    const mapping: Record<string, 'latin' | 'ea' | 'cs'> = { lt: 'latin', ea: 'ea', cs: 'cs' };
    const slot = mapping[key] || 'latin';
    const direct = ctx.theme.minorFont[slot];
    if (direct) return direct;
    if (key === 'ea' && ctx.theme.minorFont.hans) return ctx.theme.minorFont.hans;
    return typeface;
  }
  return typeface;
}

/**
 * Minimal hex-to-rgb parser for inline use.
 */
function hexToRgbInternal(hex: string): { r: number; g: number; b: number } {
  const cleaned = hex.replace(/^#/, '');
  const num = parseInt(
    cleaned.length === 3
      ? cleaned[0] + cleaned[0] + cleaned[1] + cleaned[1] + cleaned[2] + cleaned[2]
      : cleaned,
    16,
  );
  return { r: (num >> 16) & 0xff, g: (num >> 8) & 0xff, b: num & 0xff };
}

/**
 * Convert resolved color + alpha to CSS color string.
 */
function colorToCssLocal(color: string, alpha: number): string {
  const hex = color.startsWith('#') ? color : `#${color}`;
  if (alpha >= 1) return hex;
  const { r, g, b } = hexToRgbInternal(hex);
  return `rgba(${r},${g},${b},${alpha.toFixed(3)})`;
}

/**
 * Resolve a gradient fill node into a CSS linear-gradient string.
 * Used for text outline gradient effects.
 */
function resolveGradientForText(gradFill: SafeXmlNode, ctx: RenderContext): string {
  const gsLst = gradFill.child('gsLst');
  const stops: { position: number; color: string }[] = [];
  for (const gs of gsLst.children('gs')) {
    const pos = gs.numAttr('pos') ?? 0;
    const posPercent = pctToDecimal(pos) * 100;
    const { color, alpha } = resolveColor(gs, ctx);
    stops.push({ position: posPercent, color: colorToCssLocal(color, alpha) });
  }
  if (stops.length === 0) return '';
  stops.sort((a, b) => a.position - b.position);
  const stopsStr = stops.map((s) => `${s.color} ${s.position.toFixed(1)}%`).join(', ');
  const lin = gradFill.child('lin');
  if (lin.exists()) {
    const angle = angleToDeg(lin.numAttr('ang') ?? 0);
    const cssAngle = (angle + 90) % 360;
    return `linear-gradient(${cssAngle.toFixed(1)}deg, ${stopsStr})`;
  }
  return `linear-gradient(180deg, ${stopsStr})`;
}

/**
 * The solid color standing in for a gradient text fill: the average along the
 * gradient, at the opacity of its most opaque stop. Hosts keep only the text
 * color, so `background-clip: text` would leave transparent text behind.
 */
function resolveGradientTextColor(gradFill: SafeXmlNode, ctx: RenderContext): string | undefined {
  const stops = gradFill
    .child('gsLst')
    .children('gs')
    .map((gs) => {
      const { color, alpha } = resolveColor(gs, ctx);
      const { r, g, b } = hexToRgbInternal(color);
      return { position: pctToDecimal(gs.numAttr('pos') ?? 0), rgb: [r, g, b], alpha };
    })
    .sort((a, b) => a.position - b.position);
  if (stops.length === 0) return undefined;

  const sum = [0, 0, 0];
  let total = 0;
  stops.forEach((stop, i) => {
    // The end stops also cover the part before and after them.
    const from = i === 0 ? 0 : (stops[i - 1].position + stop.position) / 2;
    const to = i === stops.length - 1 ? 1 : (stop.position + stops[i + 1].position) / 2;
    const weight = (to - from) * stop.alpha;
    total += weight;
    stop.rgb.forEach((channel, c) => (sum[c] += channel * weight));
  });
  const rgb = total > 0 ? sum.map((channel) => Math.round(channel / total)) : stops[0].rgb;
  const hex = rgb.map((channel) => channel.toString(16).padStart(2, '0')).join('');
  return colorToCssLocal(hex, Math.max(...stops.map((stop) => stop.alpha)));
}

// ---------------------------------------------------------------------------
// Bullet Generation
// ---------------------------------------------------------------------------

function generateAutoNumber(type: string, index: number): string {
  const num = index + 1;
  switch (type) {
    case 'arabicPeriod':
      return `${num}.`;
    case 'arabicParenR':
      return `${num})`;
    case 'arabicParenBoth':
      return `(${num})`;
    case 'arabicPlain':
      return `${num}`;
    case 'romanUcPeriod':
      return `${toRoman(num)}.`;
    case 'romanLcPeriod':
      return `${toRoman(num).toLowerCase()}.`;
    case 'alphaUcPeriod':
      return `${String.fromCharCode(64 + (((num - 1) % 26) + 1))}.`;
    case 'alphaLcPeriod':
      return `${String.fromCharCode(96 + (((num - 1) % 26) + 1))}.`;
    case 'alphaUcParenR':
      return `${String.fromCharCode(64 + (((num - 1) % 26) + 1))})`;
    case 'alphaLcParenR':
      return `${String.fromCharCode(96 + (((num - 1) % 26) + 1))})`;
    default:
      return `${num}.`;
  }
}

function toRoman(num: number): string {
  const vals = [1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1];
  const syms = ['M', 'CM', 'D', 'CD', 'C', 'XC', 'L', 'XL', 'X', 'IX', 'V', 'IV', 'I'];
  let result = '';
  let remaining = num;
  for (let i = 0; i < vals.length; i++) {
    while (remaining >= vals[i]) {
      result += syms[i];
      remaining -= vals[i];
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// HTML string output (replaces DOM container in TextRenderer)
// ---------------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeHtmlAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

/**
 * Preserve consecutive spaces (same intent as TextRenderer innerHTML / textContent handling).
 */
function formatRunTextForHtml(raw: string): string {
  if (!raw) return '';
  if (raw.includes('\t')) {
    return escapeHtml(raw);
  }
  // Preserve the actual space glyphs. Their advance depends on the resolved
  // font; a fixed em width or a label-based indent changes authored layout.
  let leadingPrefix = '';
  let remainder = raw;
  const leadingMatch = remainder.match(/^( {2,})/);
  if (leadingMatch) {
    remainder = remainder.slice(leadingMatch[1].length);
    // NBSP preserves leading whitespace through HTML and editor serialization.
    leadingPrefix = '\u00a0'.repeat(leadingMatch[1].length);
  }
  let t = escapeHtml(remainder);
  if (/ {2}/.test(remainder)) {
    t = t.replace(/ {2}/g, ' \u00a0');
  }
  return leadingPrefix + t;
}

type SupportedTextWarp = 'textArchUp' | 'textArchDown';

function getSupportedTextWarp(textBody: TextBody): SupportedTextWarp | undefined {
  const warp = textBody.bodyProperties?.child('prstTxWarp');
  const preset = warp?.exists() ? warp.attr('prst') : undefined;
  return preset === 'textArchUp' || preset === 'textArchDown' ? preset : undefined;
}

function textRunToGlyphs(text: string): string[] {
  return Array.from(text.replace(/\s+/g, ' '));
}

function bodyTextHeightPx(textBody: TextBody, options: RenderTextBodyOptions | undefined): number {
  if (!options?.frameHeightPx || options.frameHeightPx <= 0) return 72;
  const bp = textBody.bodyProperties;
  const DEFAULT_V_INSET = 45720;
  const tIns = bp?.numAttr('tIns') ?? DEFAULT_V_INSET;
  const bIns = bp?.numAttr('bIns') ?? DEFAULT_V_INSET;
  return Math.max(24, options.frameHeightPx - emuToPx(tIns + bIns));
}

function renderTextWarp(
  textBody: TextBody,
  category: 'title' | 'body' | 'other',
  placeholder: PlaceholderInfo | undefined,
  ctx: RenderContext,
  options: RenderTextBodyOptions | undefined,
  warp: SupportedTextWarp,
): string {
  const glyphs: { text: string; style: string }[] = [];

  for (const paragraph of textBody.paragraphs) {
    const level = paragraph.level;
    const merged = buildMergedParagraphStyle(textBody, paragraph, category, placeholder, ctx);

    for (const run of paragraph.runs) {
      if (run.text === '\n' || run.ommlXml) continue;

      const runStyle: MergedRunStyle = {};
      if (merged.defRPrs) {
        for (const drp of merged.defRPrs) mergeRunProps(runStyle, drp, ctx);
      }
      if (run.properties) {
        mergeRunProps(runStyle, run.properties, ctx);
      }
      if (runStyle.color === undefined && textBody.listStyle) {
        const lstStyleLevel = findStyleAtLevel(textBody.listStyle, level);
        const lstDefRPr = lstStyleLevel.exists() ? lstStyleLevel.child('defRPr') : undefined;
        if (lstDefRPr?.exists()) {
          const fallbackStyle: MergedRunStyle = {};
          mergeRunProps(fallbackStyle, lstDefRPr, ctx);
          if (fallbackStyle.color !== undefined) runStyle.color = fallbackStyle.color;
        }
      }

      let runText = run.text ?? '';
      runText = mapRunSymbols(runText, run.properties);

      const style = runStylesToCssString(runStyle, run, options, ctx);
      for (const ch of textRunToGlyphs(runText)) {
        glyphs.push({ text: ch, style });
      }
    }
  }

  if (glyphs.length === 0) return '';

  const count = glyphs.length;
  const totalAngle = Math.min(76, Math.max(40, count * 6.5));
  const maxAngle = totalAngle / 2;
  const maxRad = (maxAngle * Math.PI) / 180;
  const xRadiusPct = Math.min(44, Math.max(30, count * 3.9));
  const yAmplitudePct = 12;
  const centerYPct = warp === 'textArchUp' ? 18 : 82;
  const heightPx = bodyTextHeightPx(textBody, options);

  let html = `<div data-pptx-text-warp="${warp}" style="position: relative;width: 100%;height: ${heightPx.toFixed(2)}px;white-space: nowrap;">`;
  for (let i = 0; i < glyphs.length; i++) {
    const ratio = count === 1 ? 0 : (i / (count - 1)) * 2 - 1;
    const angle = ratio * maxAngle;
    const rad = (angle * Math.PI) / 180;
    const curve = maxRad > 0 ? (1 - Math.cos(Math.abs(rad))) / (1 - Math.cos(maxRad)) : 0;
    const x = 50 + (maxRad > 0 ? (Math.sin(rad) / Math.sin(maxRad)) * xRadiusPct : 0);
    const y =
      warp === 'textArchUp'
        ? centerYPct + yAmplitudePct * curve
        : centerYPct - yAmplitudePct * curve;
    const rotation = warp === 'textArchUp' ? angle : -angle;
    const text = glyphs[i].text === ' ' ? '&nbsp;' : formatRunTextForHtml(glyphs[i].text);
    const style =
      `${glyphs[i].style};position: absolute;left: ${x.toFixed(2)}%;top: ${y.toFixed(2)}%;` +
      `line-height: 1;transform: translate(-50%, -50%) rotate(${rotation.toFixed(2)}deg);` +
      'transform-origin: center center;white-space: nowrap;';
    html += `<span style="${style}">${text}</span>`;
  }
  html += '</div>';
  return html;
}

// ---------------------------------------------------------------------------
// Main Render Function
// ---------------------------------------------------------------------------

/**
 * Render a text body into the provided container element.
 *
 * Implements 7-level style inheritance:
 * 1. master.defaultTextStyle
 * 2. master.textStyles[category] (titleStyle / bodyStyle / otherStyle)
 * 3. master placeholder lstStyle
 * 4. layout placeholder lstStyle
 * 5. shape lstStyle
 * 6. paragraph pPr
 * 7. run rPr
 */
/** Optional overrides when rendering text (e.g. table cell style text properties from tcTxStyle). */
export interface RenderTextBodyOptions {
  /** When set, used as text color when the run has no explicit color (e.g. table style tcTxStyle). */
  cellTextColor?: string;
  /** When set, applies bold from table style tcTxStyle (overrides inherited, yields to explicit run rPr). */
  cellTextBold?: boolean;
  /** When set, applies italic from table style tcTxStyle (overrides inherited, yields to explicit run rPr). */
  cellTextItalic?: boolean;
  /** When set, applies font family from table style tcTxStyle (overrides inherited, yields to explicit run rPr). */
  cellTextFontFamily?: string;
  /** fontRef color from shape style (e.g. SmartArt). Overrides inherited styles but yields to explicit run rPr color. */
  fontRefColor?: string;
  /**
   * When set, used as text insets (EMU) for table cells. tcPr cell margins
   * (marL/marR/marT/marB) override the bodyPr defaults — in PowerPoint table
   * cells, the tcPr margins are the source of truth for cell padding, not
   * the OOXML shape bodyPr defaults (91440/45720 EMU).
   */
  cellMargins?: { lIns: number; rIns: number; tIns: number; bIns: number };
  /**
   * Text frame width in px (shape width). Used to clamp the leading tab-fold
   * indent: a custom tab stop (a:tabLst) is an absolute column that can exceed
   * a narrow box. Without a clamp the folded `margin-left` swallows the whole
   * frame and CJK text wraps one char per line. When the
   * stop overshoots the box we cap the indent so a usable text column remains.
   */
  frameWidthPx?: number;
  /** Table width for hanging-punctuation eligibility only; never clamps tab indents. */
  punctuationFrameWidthPx?: number;
  /** Text frame height in output CSS coordinates. Used by preset text-warp layouts. */
  frameHeightPx?: number;
  /** Force paragraph text to stay on one line when PPT will grow/rotate the box instead of wrapping. */
  forceNoWrap?: boolean;
}

/** Recover font leading from the saved extent of simple shape-auto-fit labels.
 * Only use extents compatible with one natural line per paragraph. Wrapped,
 * mixed-size, bulleted, spaced and rotated bodies keep the normal layout path.
 */
function autoFitLineHeight(
  body: TextBody,
  styles: MergedParagraphStyle[],
  options?: RenderTextBodyOptions,
): string | undefined {
  const bp = body.bodyProperties;
  if (
    !bp?.child('spAutoFit').exists() ||
    !options?.frameHeightPx ||
    // With many paragraphs, one wrapped line can masquerade as small leading.
    body.paragraphs.length > 2 ||
    bp.numAttr('rot') ||
    (bp.attr('vert') && bp.attr('vert') !== 'horz') ||
    options.forceNoWrap
  )
    return undefined;
  let fontSize: number | undefined;
  for (const [index, paragraph] of body.paragraphs.entries()) {
    const style = styles[index];
    if (
      style.lineHeightAbsolute ||
      (style.lineHeight !== undefined && style.lineHeight !== '1') ||
      style.spaceBefore ||
      style.spaceBeforePct ||
      style.spaceAfter ||
      style.spaceAfterPct ||
      style.bulletChar ||
      style.bulletAutoNum ||
      !paragraph.runs.length
    )
      return undefined;
    for (const run of paragraph.runs) {
      const size = run.properties?.numAttr('sz');
      if (
        !run.text.trim() ||
        /[\n\r\t]/.test(run.text) ||
        run.ommlXml ||
        run.fldType ||
        !size ||
        run.properties?.numAttr('baseline') ||
        (fontSize !== undefined && size !== fontSize)
      )
        return undefined;
      fontSize = size;
    }
  }
  if (!fontSize) return undefined;
  const innerHeight =
    options.frameHeightPx - emuToPx((bp.numAttr('tIns') ?? 45720) + (bp.numAttr('bIns') ?? 45720));
  const pitch = innerHeight / body.paragraphs.length;
  const ratio = pitch / (((fontSize / 100) * 4) / 3);
  // Natural leading is small. A taller extent is not evidence for single-line
  // paragraphs (it may contain wrapping or unused space); don't stretch to fit.
  return ratio >= 1.05 && ratio <= 1.3 ? `${pitch.toFixed(4)}px` : undefined;
}

/** Render the text body as HTML, preserving inherited paragraph and run styles. */
export function renderTextBody(
  textBody: TextBody | undefined,
  placeholder: PlaceholderInfo | undefined,
  ctx: RenderContext,
  options?: RenderTextBodyOptions,
): string {
  if (!textBody?.paragraphs?.length) return '';

  const category = getPlaceholderCategory(placeholder);
  let bulletCounter = 0;
  const noWrap = options?.forceNoWrap || textBody.bodyProperties?.attr('wrap') === 'none';
  // ECMA-376: by default the spcBef of the first paragraph and the spcAft of the
  // last one are dropped; they count only with bodyPr@spcFirstLastPara="1".
  // Rendering them always as a margin pushes the text of a tight box down until
  // its last line is cut off.
  const spcFirstLastPara =
    textBody.bodyProperties?.attr('spcFirstLastPara') === '1' ||
    textBody.bodyProperties?.attr('spcFirstLastPara') === 'true';
  const lastParaIdx = textBody.paragraphs.length - 1;

  const paragraphStyles = textBody.paragraphs.map((paragraph) =>
    buildMergedParagraphStyle(textBody, paragraph, category, placeholder, ctx),
  );
  const savedAutoFitLineHeight = autoFitLineHeight(textBody, paragraphStyles, options);
  let html = '';
  const textWarp = getSupportedTextWarp(textBody);

  if (textWarp) {
    html = renderTextWarp(textBody, category, placeholder, ctx, options, textWarp);
  } else {
    let paraIdx = 0;
    for (const paragraph of textBody.paragraphs) {
      const isFirstPara = paraIdx === 0;
      const isLastPara = paraIdx === lastParaIdx;
      paraIdx++;
      const level = paragraph.level;

      // ---- Build merged paragraph style (7-level inheritance) ----
      const merged = paragraphStyles[paraIdx - 1];

      // ---- Apply paragraph styles (equivalent to paraDiv.style.* in TextRenderer) ----
      const paraCssParts: string[] = [];
      if (merged.align) {
        const alignMap: Record<string, string> = {
          l: 'left',
          ctr: 'center',
          r: 'right',
          just: 'justify',
          dist: 'justify',
        };
        paraCssParts.push(`text-align: ${alignMap[merged.align] || 'left'}`);
      }
      // PowerPoint's default for a hanging indent: `<a:pPr indent="-N">` pulls the
      // first line back, but authors usually leave marL out, because PowerPoint
      // assumes marL=N for a paragraph with a bullet: the bullet sits on the left
      // edge of the element and the body at +N. Without that default the first line
      // starts outside the element and the bullet overlaps its neighbour. So a
      // paragraph with a bullet, indent<0 and no explicit marL gets marL = -indent.
      let effectiveMarginLeft = merged.marginLeft;
      // Whether marL is synthesized (not in the file, taken from -indent). If so,
      // the bullet touches the left edge of the element and may cover a neighbouring
      // shape; with a real marL it hangs at marL+indent, away from the edge. The
      // padding of a symbol bullet's slot below depends on this.
      let marginLeftSynthesized = false;
      if (
        (effectiveMarginLeft === undefined || effectiveMarginLeft === 0) &&
        merged.textIndent !== undefined &&
        merged.textIndent < 0 &&
        (merged.bulletChar || merged.bulletAutoNum)
      ) {
        effectiveMarginLeft = -merged.textIndent;
        marginLeftSynthesized = true;
      }
      // Tab stop width from a:tabLst (first stop): (firstStop − marginLeft), default
      // OOXML 96px grid. Shared by the leading-indent fold and the tab-size fallback.
      const resolveTabPx = (): number => {
        let tabPx = 96;
        const firstStop = merged.tabStopsPx?.[0];
        if (firstStop !== undefined) {
          const ml = effectiveMarginLeft ?? 0;
          const derived = firstStop - ml;
          if (derived >= 1) tabPx = derived;
        }
        return tabPx;
      };

      // ── Folding leading tabs and spaces into the indent ────────────────
      // PowerPoint files use leading tabs (with a:tabLst) and/or spaces to push a
      // title or list line to the right of an icon. A renderer that outputs the HTML
      // as it is handles a bare \t (white-space:pre + tab-size) and the empty
      // inline-block that spaces turn into. An editor that parses the HTML again
      // with ProseMirror does not: in the nesting of an outer div and one wrapper
      // div per line, which absolute line heights produce, margin-left survives and
      // text-indent is lost. So the leading whitespace is folded into margin-left.
      // These lines are single, so moving the whole block looks the same as
      // indenting its first line. The widths reuse tabPx / 0.25em. Folding happens
      // only when the line starts with a tab, and the folded whitespace is stripped
      // from the runs (see the run loop below).
      let leadingStripChars = 0;
      let leadingFoldedTabs = 0;
      let leadingFoldPx = 0;
      let leadingFoldEm = 0;
      let leadingSawTab = false;
      let leadingFirstStop: number | undefined;
      {
        let spaceCount = 0;
        let consumed = 0;
        let sawTab = false;
        let stop = false;
        for (const run of paragraph.runs) {
          if (stop) break;
          const txt = run.text ?? '';
          if (txt === '') continue;
          let i = 0;
          while (i < txt.length && (txt[i] === '\t' || txt[i] === ' ')) {
            if (txt[i] === '\t') {
              leadingFoldedTabs++;
              sawTab = true;
            } else spaceCount++;
            i++;
          }
          consumed += i;
          if (i < txt.length) stop = true;
        }
        if (sawTab) {
          // A custom a:tabLst stop is an ABSOLUTE column. A leading tab advances
          // the text to that stop; if the stop sits at/behind the paragraph marL
          // it can't move text backwards, so the tab adds nothing to marginLeft.
          // (Example: a tab at 35.5px behind a marL of 49px. Falling back to the
          // default 96px grid would wrongly push the paragraph to marL+96=145px.)
          // Only a paragraph without its own tabLst uses 96.
          const firstStop = merged.tabStopsPx?.[0];
          const ml = effectiveMarginLeft ?? 0;
          const tabAdvance = firstStop !== undefined ? Math.max(0, firstStop - ml) : 96;
          leadingFoldPx = leadingFoldedTabs * tabAdvance;
          leadingFoldEm = spaceCount * 0.25;
          leadingStripChars = consumed;
          leadingSawTab = true;
          leadingFirstStop = firstStop;
        }
      }

      let finalMarginLeftPx: number | undefined;
      if (effectiveMarginLeft !== undefined || leadingFoldPx > 0 || leadingFoldEm > 0) {
        if (leadingFoldPx > 0 || leadingFoldEm > 0) {
          let mlPx = (effectiveMarginLeft ?? 0) + leadingFoldPx;
          // Clamp against the frame width: a tabLst stop is an absolute column
          // that may sit past a narrow box (e.g. a stop at 145px in a box 123px wide).
          // Unclamped, margin-left takes the whole box and CJK text wraps one char per
          // line. Keep at least half of the box for the text; a wide box never gets here.
          const frameW = options?.frameWidthPx;
          if (frameW && frameW > 0) {
            const maxMlPx = Math.max(0, frameW - frameW * 0.5);
            if (mlPx > maxMlPx) mlPx = maxMlPx;
          }
          finalMarginLeftPx = mlPx;
          paraCssParts.push(
            `margin-left: ${leadingFoldEm > 0 ? `calc(${mlPx.toFixed(2)}px + ${leadingFoldEm.toFixed(2)}em)` : `${mlPx}px`}`,
          );
        } else {
          finalMarginLeftPx = effectiveMarginLeft;
          paraCssParts.push(`margin-left: ${effectiveMarginLeft}px`);
        }
      }
      // text-indent: when a leading tab folded but its stop is at/behind marL
      // (leadingFoldPx === 0), the tab still nudges the FIRST line forward to the
      // stop — wrapped lines stay at marL. Position the first line at the stop so
      // it clears a left-side icon. An editor that drops text-indent
      // → first line falls back to marL(≥stop here), still clearing the icon.
      const tabStopBehindMargin =
        leadingSawTab && leadingFirstStop !== undefined && leadingFoldPx === 0;
      if (tabStopBehindMargin && finalMarginLeftPx !== undefined) {
        const firstLineIndentPx = leadingFirstStop! - finalMarginLeftPx;
        paraCssParts.push(`text-indent: ${firstLineIndentPx.toFixed(2)}px`);
      } else if (merged.textIndent !== undefined) {
        paraCssParts.push(`text-indent: ${merged.textIndent}px`);
      }
      // Preserve saved font leading for simple auto-fit labels. Other frames
      // retain the established explicit/default single-spacing behavior.
      const effectiveLineHeight = savedAutoFitLineHeight ?? merged.lineHeight ?? '1';
      paraCssParts.push(`line-height: ${effectiveLineHeight}`);
      // Determine effective font size for percentage-based spacing
      // Use defRPr or first run's font size, fallback to 12pt
      let effectiveFontSize = 12; // default 12pt
      if (merged.defRPrs) {
        for (const drp of merged.defRPrs) {
          const sz = drp.numAttr('sz');
          if (sz !== undefined) effectiveFontSize = sz / 100;
        }
      }
      const inheritedFontSize = effectiveFontSize;
      if (paragraph.runs.length > 0 && paragraph.runs[0].properties) {
        const sz = paragraph.runs[0].properties.numAttr('sz');
        if (sz !== undefined) effectiveFontSize = sz / 100;
      }

      // Office may hang the blank half of a final full-width punctuation mark.
      // Only recover a short CJK line that fits after this half-em compression;
      // do not disable wrapping or resize the text frame for ordinary prose.
      const paragraphText = paragraph.runs.map((r) => r.text ?? '').join('');
      const bp = textBody.bodyProperties;
      const availableWidth =
        (options?.punctuationFrameWidthPx ?? options?.frameWidthPx ?? 0) -
        emuToPx(
          (options?.cellMargins?.lIns ?? bp?.numAttr('lIns') ?? 91440) +
            (options?.cellMargins?.rIns ?? bp?.numAttr('rIns') ?? 91440),
        );
      const emWidth = (effectiveFontSize * 4) / 3;
      const compactFinalPunctuation =
        merged.hangingPunctuation === true &&
        !noWrap &&
        (!bp?.attr('vert') || bp.attr('vert') === 'horz') &&
        (bp?.numAttr('numCol') ?? 1) === 1 &&
        (bp?.child('normAutofit').numAttr('fontScale') ?? 100000) === 100000 &&
        !merged.marginLeft &&
        !merged.textIndent &&
        !merged.bulletChar &&
        !merged.bulletAutoNum &&
        /^[\u3400-\u9fff]{1,12}[，。！？；：、]$/.test(paragraphText) &&
        paragraphText.length * emWidth > availableWidth &&
        (paragraphText.length - 0.5) * emWidth <= availableWidth &&
        !(merged.defRPrs ?? []).some((r) => r.numAttr('spc') || r.numAttr('baseline')) &&
        paragraph.runs.every(
          (r) =>
            !r.ommlXml &&
            !r.properties?.numAttr('spc') &&
            !r.properties?.numAttr('baseline') &&
            (r.properties?.numAttr('sz') ?? inheritedFontSize * 100) === effectiveFontSize * 100,
        );
      const lastTextRun = [...paragraph.runs].reverse().find((r) => !!r.text);

      // Empty paragraph (no visible runs → renders as a bare <br/>): PowerPoint
      // sizes the blank line from its end-of-paragraph mark (endParaRPr). Without
      // a font-size the <br/> collapses to the container default and the blank
      // line reserves too little height — e.g. two blank paragraphs that make room
      // for a separate formula floating over the text box: too low, and the text
      // after them moves up and overlaps the formula.
      // Whitespace-only paragraphs (just tabs/spaces) are pure spacers: their
      // glyphs get stripped by the leading-tab fold, so they must be sized like
      // empty paragraphs (font-size at the <p>, from the run/endParaRPr) or the
      // line-height collapses to the container default. Example: a paragraph with
      // sz=3600 and only a \t pushes a number below an icon. Testing .length>0 would
      // call it non-empty and lose its 36pt line, and the number would land on the
      // icon. trim() treats a whitespace-only paragraph as an empty one.
      const paraHasVisibleRuns = paragraph.runs.some(
        (r) => r.text != null && r.text.trim().length > 0,
      );
      if (!paraHasVisibleRuns && paragraph.endParaRPr) {
        const epSz = paragraph.endParaRPr.numAttr('sz');
        if (epSz !== undefined) effectiveFontSize = epSz / 100;
      }
      if (!paraHasVisibleRuns) {
        paraCssParts.push(`font-size: ${effectiveFontSize}pt`);
      }

      // CSS line-height places the extra leading (lineHeight − 1) × fontSize
      // half above and half below the glyph, while PowerPoint pushes ALL of it
      // above the first line — most visible on cover titles that use a large
      // lnSpc value like 220% to create a deliberate gap between chapter number
      // and the chapter title. Without the compensation, that "deliberate gap"
      // ends up half its intended size in the browser. We only top up the
      // missing half on unitless line-heights > 1; absolute spcPts already
      // encode the exact line height and shouldn't be double-counted.
      // Only top up the leading for paragraphs that actually have glyphs. An EMPTY
      // (blank) paragraph is a pure spacer — PowerPoint reserves exactly lnSpc ×
      // fontSize for it, with no extra half-leading above. Adding padding-top to
      // blank lines over-reserves height; on decks that stack several blank
      // paragraphs to push a bottom block down the drift
      // accumulates and the bottom text slips below its box.
      if (
        paraHasVisibleRuns &&
        !merged.lineHeightAbsolute &&
        /^[\d.]+$/.test(effectiveLineHeight)
      ) {
        const lh = parseFloat(effectiveLineHeight);
        if (lh > 1) {
          const extraHalf = ((lh - 1) / 2) * effectiveFontSize;
          if (extraHalf > 0.01) {
            paraCssParts.push(`padding-top: ${extraHalf.toFixed(2)}pt`);
          }
        }
      }

      // The first spcBef and the last spcAft count only with bodyPr@spcFirstLastPara=1.
      const applySpaceBefore = !isFirstPara || spcFirstLastPara;
      const applySpaceAfter = !isLastPara || spcFirstLastPara;
      if (applySpaceBefore && merged.spaceBefore !== undefined && merged.spaceBefore !== 0) {
        paraCssParts.push(`margin-top: ${merged.spaceBefore}pt`);
      } else if (
        applySpaceBefore &&
        merged.spaceBeforePct !== undefined &&
        merged.spaceBeforePct !== 0
      ) {
        paraCssParts.push(`margin-top: ${merged.spaceBeforePct * effectiveFontSize}pt`);
      }
      if (applySpaceAfter && merged.spaceAfter !== undefined && merged.spaceAfter !== 0) {
        paraCssParts.push(`margin-bottom: ${merged.spaceAfter}pt`);
      } else if (
        applySpaceAfter &&
        merged.spaceAfterPct !== undefined &&
        merged.spaceAfterPct !== 0
      ) {
        paraCssParts.push(`margin-bottom: ${merged.spaceAfterPct * effectiveFontSize}pt`);
      }

      // ---- Bullets ----
      // Suppress bullets for metadata placeholders (slide number, date, footer)
      // Also suppress for empty paragraphs (no visible runs) — PowerPoint never shows bullets for them
      const hasVisibleRuns = paragraph.runs.some((r) => r.text != null && r.text.length > 0);
      const suppressBullet =
        !hasVisibleRuns ||
        placeholder?.type === 'sldNum' ||
        placeholder?.type === 'dt' ||
        placeholder?.type === 'ftr' ||
        placeholder?.type === 'title' ||
        placeholder?.type === 'ctrTitle' ||
        placeholder?.type === 'subTitle';
      let bulletPrefix = '';
      if (!suppressBullet && merged.bulletNone !== true) {
        if (merged.bulletChar) {
          bulletPrefix = merged.bulletChar;
        } else if (merged.bulletAutoNum) {
          bulletPrefix = generateAutoNumber(merged.bulletAutoNum, bulletCounter);
          bulletCounter++;
        }
      }

      // When line spacing is absolute (spcPts), wrap each line in a block-level
      // div with explicit height. This ensures exact spacing regardless of font
      // metrics — CJK fonts (e.g. Microsoft YaHei) and bold faces often have
      // ascent+descent larger than the spcPts value, which causes the browser
      // to grow the line-box past the CSS line-height and silently overflow the
      // text frame. Using a fixed-height div with overflow: visible keeps each
      // line's layout footprint at exactly spcPts, matching PowerPoint behavior
      // even for single-line paragraphs.
      // tab-size only serves the tabs left after folding (rare, not at the start of a
      // line); leading tabs are already part of margin-left.
      const totalTabs = paragraph.runs.reduce(
        (n, r) => n + (r.text ? (r.text.match(/\t/g)?.length ?? 0) : 0),
        0,
      );
      const useTabColumns =
        totalTabs > leadingFoldedTabs &&
        // Formula layout cannot be measured with plain-text canvas metrics.
        !paragraph.runs.some((run) => run.ommlXml);
      if (totalTabs - leadingFoldedTabs > 0 && !useTabColumns) {
        paraCssParts.push(`tab-size: ${resolveTabPx().toFixed(2)}px`);
      }
      if (noWrap) {
        paraCssParts.push('white-space: nowrap');
      }
      const useLineWrappers = !!(merged.lineHeightAbsolute && merged.lineHeight);

      const paraCss = paraCssParts.join(';');
      const openTag = useLineWrappers
        ? `<div${paraCss ? ` style="${paraCss};"` : ''}>`
        : `<p${paraCss ? ` style="${paraCss};"` : ''}>`;
      const closeTag = useLineWrappers ? '</div>' : '</p>';
      html += openTag;

      // Build bullet HTML up front. We emit it AFTER opening the line wrapper
      // (when wrappers are on) so the bullet sits inline with the first line of
      // content; emitting an inline <span> before a block-level wrapper <div>
      // would push the content onto the next line and shift the whole paragraph.
      let bulletHtml = '';
      let bulletSlotWidthPx = 0;
      let tabBulletText = '';
      let tabBulletStyle = '';
      if (bulletPrefix) {
        // Compute the first-run effective style once so the bullet can inherit
        // color, font-size, AND font-family from it. Without this, auto-number
        // bullets like (1)/(2)/(3) on a dark slide rendered as tiny black text
        // because the <span> had only color set and the inherited font-size
        // from the BaseTextElement wrapper fell back to the browser default.
        const firstRunStyle: MergedRunStyle = {};
        if (merged.defRPrs) {
          for (const drp of merged.defRPrs) mergeRunProps(firstRunStyle, drp, ctx);
        }
        if (paragraph.runs.length > 0 && paragraph.runs[0].properties) {
          mergeRunProps(firstRunStyle, paragraph.runs[0].properties, ctx);
        }

        // Bullet color: 1) explicit buClr from list style, 2) first run effective color, 3) listStyle defRPr, 4) options fallback
        let bulletColor: string | undefined;
        if (merged.bulletColorNode && merged.bulletColorNode.exists()) {
          bulletColor = resolveColorToCss(merged.bulletColorNode, ctx);
        }
        if (bulletColor === undefined) {
          bulletColor = firstRunStyle.color;
        }
        if (bulletColor === undefined && textBody.listStyle) {
          const lstStyleLevel = findStyleAtLevel(textBody.listStyle, level);
          if (lstStyleLevel.exists()) {
            const lstDefRPr = lstStyleLevel.child('defRPr');
            if (lstDefRPr.exists()) {
              const fallbackStyle: MergedRunStyle = {};
              mergeRunProps(fallbackStyle, lstDefRPr, ctx);
              if (fallbackStyle.color !== undefined) {
                bulletColor = fallbackStyle.color;
              }
            }
          }
        }
        const bColor = bulletColor ?? options?.fontRefColor ?? options?.cellTextColor ?? '#000000';

        let displayChar = bulletPrefix;
        let bFontCss = '';
        const isSymbolBullet = !!(merged.bulletFont && isSymbolFont(merged.bulletFont));
        if (isSymbolBullet) {
          displayChar = symbolFontCharToUnicode(bulletPrefix, merged.bulletFont!);
        } else if (merged.bulletFont) {
          bFontCss = `font-family: ${merged.bulletFont};`;
        } else if (firstRunStyle.fontFamily) {
          // Match the first run's resolved font so the bullet doesn't fall back
          // to the browser's default serif on top of a slide that uses a sans
          // body font (or vice versa).
          bFontCss = `font-family: ${firstRunStyle.fontFamily};`;
        }

        // Bullet font-size: always emit so the bullet sizes with the paragraph
        // rather than the wrapper's inherited size. buSzPct (when present)
        // scales relative to the run font-size — same semantics as PowerPoint.
        const baseSize = firstRunStyle.fontSize ?? effectiveFontSize;
        const bulletPt =
          merged.bulletSizePct !== undefined && merged.bulletSizePct !== 1
            ? baseSize * merged.bulletSizePct
            : baseSize;
        const bSizeCss = `font-size: ${bulletPt.toFixed(1)}pt;`;

        // The bullet of a hanging-indent paragraph fills the hanging area with an
        // inline-block slot: the bullet sits at marL+indent, where the first line
        // starts, and the slot pushes the text to element_x + marL, in line with the
        // wrapped lines. This is what PowerPoint achieves with bullet + tab. Without
        // the slot the text touches the bullet glyph and the wrapped lines are
        // indented further than the first one.
        const useBulletSlot =
          effectiveMarginLeft !== undefined &&
          effectiveMarginLeft > 0 &&
          merged.textIndent !== undefined &&
          merged.textIndent < 0;
        if (useBulletSlot) {
          // The slot is |indent| wide, not marL: margin-left:marL and text-indent:indent
          // on the <p> already start the first line at marL+indent, so the slot only has
          // to reach marL. With marL as its width, a real marL much larger than |indent|
          // (e.g. 78 and -30) would push the text past marL, far from its bullet. For a
          // synthesized marL the two are equal.
          const slotWidthPx = -(merged.textIndent ?? 0);
          bulletSlotWidthPx = slotWidthPx;
          // Where a symbol bullet's glyph goes:
          // - Synthesized marL (the bullet touches the left edge of the element and may
          //   cover a neighbouring shape): padding-left:16px inside the slot moves the
          //   glyph to the right, clear of that shape; the body does not move.
          // - Real marL: the glyph hangs at marL+indent (left-aligned, no padding), as in
          //   PowerPoint. Padding would push it onto the text.
          const symbolSlotPad = marginLeftSynthesized
            ? 'padding-left:16px;box-sizing:border-box;'
            : 'box-sizing:border-box;';
          // An ordinary list bullet (•, ◦ and other glyphs that are not from a symbol
          // font) goes to the right of the slot, 0.4em before the text. Wrapped lines
          // keep their indent and stay in line with the first one.
          const slotPad = isSymbolBullet
            ? symbolSlotPad
            : 'text-align:right;padding-right:0.4em;box-sizing:border-box;';
          // text-indent:0 — a hanging-indent paragraph has `text-indent:-N` on the <p>.
          // CSS lets the inline-block slot inherit it as a block container, which would
          // move the glyph another N to the left, outside the element. Resetting it on
          // the slot keeps the glyph at its padding; the body and the wrapped lines are
          // still placed by the <p>.
          bulletHtml = `<span style="display:inline-block;width:${slotWidthPx}px;text-indent:0;${slotPad}${bFontCss}${bSizeCss}color: ${bColor};">${escapeHtml(displayChar)}</span>`;
        } else {
          tabBulletText = `${displayChar} `;
          tabBulletStyle = `${bFontCss}${bSizeCss}`;
          bulletHtml = `<span style="${bFontCss}${bSizeCss}color: ${bColor};">${escapeHtml(displayChar)} </span>`;
        }
      }

      let currentLineDivOpen = false;
      const openLineWrapper = () => {
        if (!useLineWrappers || !merged.lineHeight) return;
        // Fixed `height` (not min-height) pins each line to exactly spcPts — the
        // PowerPoint line pitch — regardless of the font's content area. CJK faces
        // (self-hosted SourceHanSerif/Sans) report a content area noticeably taller
        // than spcPts (e.g. 15pt glyphs ≈ 30px vs a 19.15pt≈25.5px pitch); with
        // `min-height` Chrome grows the line box to that content area, so every
        // absolute-spaced line is a few px too tall. Stacked over a column the drift
        // pushes bottom blocks down and out of their boxes.
        // Trade-off: a single logical paragraph whose text SOFT-wraps to >1 visual
        // line will overflow this fixed-height box (overlapping the next paragraph),
        // since one wrapper == one logical line. Explicit line breaks are safe (each
        // `\n` opens its own wrapper). Acceptable here: absolute-spaced paragraphs in
        // these decks are single-line; matching the line pitch matters more.
        // min-height, not height: a fixed height matches PowerPoint's line pitch
        // exactly, but cannot reflow once the text is edited in place: added lines
        // overflow the box, and the text looks different while editing and after it is
        // saved and parsed again. With min-height the box grows with the edit. The
        // cost: a single line may be a few px too tall when the content area of a CJK
        // font is slightly higher than spcPts.
        html += `<div style="min-height: ${merged.lineHeight};overflow: visible">`;
        currentLineDivOpen = true;
      };
      const closeLineWrapper = () => {
        if (currentLineDivOpen) {
          html += '</div>';
          currentLineDivOpen = false;
        }
      };

      if (useLineWrappers) {
        // wrapper mode: open wrapper then emit bullet inside, so the inline
        // bullet shares the first line baseline with the run content. Empty
        // paragraphs need no <br/> — the wrapper <div> already has a fixed line
        // height, and an extra <br/> would double the empty paragraph's footprint.
        openLineWrapper();
        html += bulletHtml;
      } else {
        // legacy <p> path: bullet first, then a blank-line filler for an otherwise
        // empty paragraph. Use &nbsp; (NOT <br/>): a trailing <br/> renders as 1 line
        // in raw-HTML renderers, but ProseMirror adds a trailingBreak after a hard_break
        // at the end (<br><br>), so an empty paragraph becomes 2 lines and everything
        // below it moves down. &nbsp; is exactly 1 line in both
        // (height = font-size × line-height).
        html += bulletHtml;
        // Blank-line filler: an empty <p> reserves NO height (height 0) regardless
        // of font-size/line-height — it needs an inline box. Emit &nbsp; whenever
        // the paragraph has no VISIBLE runs, which now also covers whitespace-only
        // spacer paragraphs whose tab/space runs get stripped by the leading fold
        // (without it an empty paragraph with sz=3600 has no height, and the content
        // below it moves up).
        if (!paraHasVisibleRuns) {
          html += '&nbsp;';
        }
      }

      // Merge consecutive runs with identical style strings into a single <span>,
      // matching pptxtojson's compact HTML output for better pptist compatibility.
      let prevStyleStr: string | null = null;
      let prevIsLink = false;
      let accumulatedText = '';
      let tabCursorPx =
        (tabStopBehindMargin
          ? leadingFirstStop!
          : (finalMarginLeftPx ?? 0) + (merged.textIndent ?? 0)) + bulletSlotWidthPx;
      // Use actual browser font metrics to decide which stop follows the text.
      // The output contains fixed column widths, so consumers need no tab support.
      const tabMeasure =
        useTabColumns && typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(1, 1).getContext('2d')
          : null;
      const measureTabText = (text: string, paintStyle: string): number => {
        // Read the same resolved CSS we emit, including table overrides and caps.
        const sizePx =
          // Baseline shifts append a smaller font-size; CSS uses the last declaration.
          (Number(
            Array.from(paintStyle.matchAll(/font-size: ([\d.]+)pt/g)).pop()?.[1] ??
              effectiveFontSize,
          ) *
            4) /
          3;
        const spacingPx =
          (Number(paintStyle.match(/letter-spacing: (-?[\d.]+)pt/)?.[1] ?? 0) * 4) / 3;
        if (paintStyle.includes('text-transform: uppercase')) text = text.toUpperCase();
        let width: number;
        if (tabMeasure) {
          const family = paintStyle.match(/font-family: ([^;]+)/)?.[1] ?? 'Arial';
          const italic = paintStyle.includes('font-style: italic') ? 'italic ' : '';
          const bold = paintStyle.includes('font-weight: bold') ? 'bold ' : '';
          const caps = paintStyle.includes('font-variant: small-caps') ? 'small-caps ' : '';
          tabMeasure.font = `${italic}${caps}${bold}${sizePx}px ${family}`;
          tabMeasure.fontKerning = paintStyle.includes('font-kerning: none') ? 'none' : 'normal';
          width = tabMeasure.measureText(text).width;
        } else {
          // Deterministic fallback for server-side imports without a canvas.
          width = Array.from(text).reduce(
            (sum, char) =>
              sum + (char === ' ' ? 0.25 : char.charCodeAt(0) > 255 ? 1 : 0.5) * sizePx,
            0,
          );
        }
        return width + Array.from(text).length * spacingPx;
      };

      if (useTabColumns && tabBulletText) {
        tabCursorPx += measureTabText(tabBulletText, tabBulletStyle);
      }

      const flushAccumulatedRun = () => {
        if (!accumulatedText || prevStyleStr === null) return;
        html += `<span style="${prevStyleStr}">${accumulatedText}</span>`;
        accumulatedText = '';
      };

      for (const run of paragraph.runs) {
        // Inline formula run (a formula within a line of text): render as inline KaTeX
        // so the surrounding text isn't lost and the formula isn't pulled out into its
        // own stacked block. Falls back to the formula's plain text on failure.
        if (run.ommlXml) {
          flushAccumulatedRun();
          prevStyleStr = null;
          const mStyle: MergedRunStyle = {};
          if (merged.defRPrs) {
            for (const drp of merged.defRPrs) mergeRunProps(mStyle, drp, ctx);
          }
          if (run.properties) mergeRunProps(mStyle, run.properties, ctx);
          const mSizePt = mStyle.fontSize ?? effectiveFontSize;
          // OMML run color (a:rPr>solidFill) is dropped by the latex conversion, so
          // when the inline formula is one color, resolve it from the captured node.
          const mathColorNode = (run as { mathColorNode?: SafeXmlNode }).mathColorNode;
          const mColor =
            mathColorNode && mathColorNode.exists()
              ? resolveColorToCss(mathColorNode, ctx)
              : (mStyle.color ?? options?.fontRefColor ?? '#000000');
          const latex = ommlToLatexJs(run.ommlXml);
          let mathHtml = '';
          if (latex) {
            try {
              // throwOnError:true so invalid LaTeX throws → we fall back to the
              // formula's plain text below, instead of KaTeX printing the raw
              // source in red.
              mathHtml = katex.renderToString(
                latex,
                safeKatexOptions({
                  displayMode: false,
                  throwOnError: true,
                }),
              );
            } catch {
              mathHtml = '';
            }
          }
          const inlineBody = mathHtml || formatRunTextForHtml(run.text ?? '');
          if (inlineBody) {
            html += `<span style="font-size: ${mSizePt.toFixed(1)}pt;color: ${mColor};">${inlineBody}</span>`;
          }
          prevIsLink = false;
          continue;
        }
        if (run.text === '\n') {
          tabCursorPx = finalMarginLeftPx ?? 0;
          flushAccumulatedRun();
          prevStyleStr = null;
          if (useLineWrappers) {
            closeLineWrapper();
            openLineWrapper();
          } else {
            html += '<br/>';
          }
          continue;
        }

        // Build merged run style
        const runStyle: MergedRunStyle = {};

        // Apply default run properties from all inherited defRPr nodes
        if (merged.defRPrs) {
          for (const drp of merged.defRPrs) mergeRunProps(runStyle, drp, ctx);
        }

        // Level 7: run rPr
        if (run.properties) {
          mergeRunProps(runStyle, run.properties, ctx);
        }

        // Fallback: if no color resolved yet, check the shape's lstStyle defRPr.
        if (runStyle.color === undefined && textBody.listStyle) {
          const lstStyleLevel = findStyleAtLevel(textBody.listStyle, level);
          if (lstStyleLevel.exists()) {
            const lstDefRPr = lstStyleLevel.child('defRPr');
            if (lstDefRPr.exists()) {
              const fallbackStyle: MergedRunStyle = {};
              mergeRunProps(fallbackStyle, lstDefRPr, ctx);
              if (fallbackStyle.color !== undefined) {
                runStyle.color = fallbackStyle.color;
              }
            }
          }
        }

        let runText = run.text ?? '';
        // Strip the leading whitespace that was folded into the paragraph's indent
        // (see above). A run that held nothing else is empty now and is skipped.
        if (leadingStripChars > 0 && runText) {
          let k = 0;
          while (
            k < runText.length &&
            leadingStripChars > 0 &&
            (runText[k] === '\t' || runText[k] === ' ')
          ) {
            k++;
            leadingStripChars--;
          }
          if (k > 0) runText = runText.slice(k);
          if (runText === '') continue;
        }
        // <a:fld type="..."> is a dynamic field. The node often has no <a:t> child,
        // because PowerPoint computes the text when it shows the slide, so the parser
        // gets an empty string. The usual ones:
        //   - slidenum: the number of the slide (1-based)
        //   - datetime / datetime1..n: the current date, as mm/dd/yyyy for now; exact
        //     formatting is up to the caller
        // Any other type keeps the text from the parser (mostly empty as well).
        if ((run as { fldType?: string }).fldType) {
          const type = (run as { fldType?: string }).fldType;
          if (type === 'slidenum') {
            if (!runText) runText = String(ctx.slide.index + 1);
          }
        }
        runText = mapRunSymbols(runText, run.properties);
        const inner =
          compactFinalPunctuation && run === lastTextRun
            ? formatRunTextForHtml(runText.slice(0, -1)) +
              `<span${options?.punctuationFrameWidthPx !== undefined ? ' data-pptx-hanging-punctuation="true"' : ''} style="display:inline-block;width:0.5em">${escapeHtml(runText.slice(-1))}</span>`
            : formatRunTextForHtml(runText);
        const tabStyleSuffix = runText.includes('\t') ? ';white-space: pre' : '';

        const styleStr = runStylesToCssString(runStyle, run, options, ctx) + tabStyleSuffix;
        const isLink = !!runStyle.hlinkClick;

        if (useTabColumns) {
          flushAccumulatedRun();
          prevStyleStr = null;
          const paintStyle = runStylesToCssString(runStyle, run, options, ctx);
          const paint = (text: string) =>
            isLink
              ? `<a href="${escapeHtmlAttr(runStyle.hlinkClick!)}" target="_blank" rel="noopener noreferrer" style="${paintStyle}">${formatRunTextForHtml(text)}</a>`
              : `<span style="${paintStyle}">${formatRunTextForHtml(text)}</span>`;
          const lines = runText.split('\n');
          for (let line = 0; line < lines.length; line++) {
            if (line > 0) {
              html += '<br/>';
              tabCursorPx = finalMarginLeftPx ?? 0;
            }
            const parts = lines[line].split('\t');
            for (let part = 0; part < parts.length; part++) {
              const text = parts[part];
              const textEndPx = tabCursorPx + measureTabText(text, paintStyle);
              if (part < parts.length - 1) {
                const grid = merged.defaultTabSizePx ?? 96;
                const stop =
                  merged.tabStopsPx?.find((pos) => pos > textEndPx + 0.01) ??
                  (Math.floor((textEndPx + 0.01) / grid) + 1) * grid;
                const widthPt = ((stop - tabCursorPx) * 3) / 4;
                // Server estimates can undercount wide glyphs. Let their columns
                // grow to the painted text width so following content cannot overlap.
                const minWidth = tabMeasure ? '' : 'min-width:max-content;';
                html += `<span data-pptx-tab-column="true" style="display:inline-block;width:${widthPt.toFixed(2)}pt;${minWidth}text-indent:0;text-align:left;white-space:pre;">${text ? paint(text) : ''}</span>`;
                tabCursorPx = stop;
              } else if (text) {
                html += paint(text);
                tabCursorPx = textEndPx;
              }
            }
          }
          prevIsLink = false;
          continue;
        }

        if (isLink) {
          flushAccumulatedRun();
          prevStyleStr = null;
          const href = escapeHtmlAttr(runStyle.hlinkClick!);
          html += `<a href="${href}" target="_blank" rel="noopener noreferrer" style="${styleStr}">${inner}</a>`;
        } else if (prevStyleStr === styleStr && !prevIsLink) {
          accumulatedText += inner;
        } else {
          flushAccumulatedRun();
          prevStyleStr = styleStr;
          accumulatedText = inner;
        }
        prevIsLink = isLink;
      }
      flushAccumulatedRun();

      if (useLineWrappers) {
        closeLineWrapper();
      }

      // endParaRPr: when the paragraph ends with a line break (trailing \n),
      // the end-of-paragraph mark (endParaRPr) defines the font size for the
      // trailing blank line. Without this, bottom-anchored text boxes render
      // content too low because the trailing space is too small.
      if (paragraph.endParaRPr) {
        const lastRun = paragraph.runs[paragraph.runs.length - 1];
        if (lastRun?.text === '\n') {
          const epSz = paragraph.endParaRPr.numAttr('sz');
          if (epSz !== undefined) {
            html += `<span style="font-size: ${(epSz / 100).toFixed(4)}pt">&#x200B;</span>`;
          }
        }
      }

      html += closeTag;
    }
  }

  // Apply bodyPr text insets (lIns/rIns/tIns/bIns) as a wrapping div with padding.
  // OOXML defaults: lIns=91440, tIns=45720, rIns=91440, bIns=45720 (EMU).
  // Always emit the padding wrapper so the consumer doesn't need to know defaults.
  // For table cells, `cellMargins` (from tcPr marL/marR/marT/marB) takes
  // precedence — PowerPoint uses cell margins, not bodyPr defaults, for the
  // padding inside table cells. Explicit bodyPr insets on the cell's txBody
  // still win (rare but spec-allowed override).
  const bp = textBody.bodyProperties;
  if (bp?.exists()) {
    const cm = options?.cellMargins;
    const DEFAULT_H_INSET = 91440;
    const DEFAULT_V_INSET = 45720;
    const lIns = bp.numAttr('lIns') ?? cm?.lIns ?? DEFAULT_H_INSET;
    const rIns = bp.numAttr('rIns') ?? cm?.rIns ?? DEFAULT_H_INSET;
    const tIns = bp.numAttr('tIns') ?? cm?.tIns ?? DEFAULT_V_INSET;
    const bIns = bp.numAttr('bIns') ?? cm?.bIns ?? DEFAULT_V_INSET;
    const pt = (emu: number) => parseFloat((emu / 12700).toFixed(2));
    html = `<div data-pptx-text-insets="true" style="padding: ${pt(tIns)}pt ${pt(rIns)}pt ${pt(bIns)}pt ${pt(lIns)}pt;">${html}</div>`;
  }

  return html;
}

/** Maps TextRenderer run loop (element.style) to a single `style=""` string. */
function runStylesToCssString(
  runStyle: MergedRunStyle,
  run: TextRun,
  options: RenderTextBodyOptions | undefined,
  ctx: RenderContext,
): string {
  const fontSize = runStyle.fontSize || 12;
  const parts: string[] = [];
  parts.push(`font-size: ${fontSize}pt`);

  // Bold: explicit run rPr > cellTextBold (table style tcTxStyle) > inherited styles
  const hasExplicitRunBold = run.properties?.attr('b') !== undefined;
  if (hasExplicitRunBold ? runStyle.bold : (options?.cellTextBold ?? runStyle.bold)) {
    parts.push('font-weight: bold');
  }
  // Italic: explicit run rPr > cellTextItalic (table style tcTxStyle) > inherited styles
  const hasExplicitRunItalic = run.properties?.attr('i') !== undefined;
  if (hasExplicitRunItalic ? runStyle.italic : (options?.cellTextItalic ?? runStyle.italic)) {
    parts.push('font-style: italic');
  }

  const decorations: string[] = [];
  // Text hyperlinks have their own underline, independent of ordinary rPr u.
  // Shape hyperlinks never enter this run-level styling path.
  if (runStyle.hlinkClick || runStyle.underline) decorations.push('underline');
  if (runStyle.strikethrough) decorations.push('line-through');
  if (decorations.length > 0) {
    parts.push(`text-decoration: ${decorations.join(' ')}`);
  }

  // Resolve the ordinary text fill first; the hyperlink color policy below
  // can override it with the document theme color.
  // cellTextColor from table style overrides inherited cascade colors but yields to explicit run/paragraph solidFill/gradFill.
  // fontRefColor overrides inherited styles but yields to explicit run solidFill/gradFill.
  const hasExplicitRunColor =
    run.properties?.child('solidFill').exists() || run.properties?.child('gradFill').exists();
  let effectiveColor: string | undefined;
  if (options?.fontRefColor) {
    effectiveColor = hasExplicitRunColor ? runStyle.color : options.fontRefColor;
  } else if (options?.cellTextColor && !hasExplicitRunColor) {
    effectiveColor = options.cellTextColor;
  } else {
    effectiveColor = runStyle.color;
  }

  // Text hyperlinks use the theme color unless Office's hlinkClr explicitly
  // selects the text fill. Visible URL text and named links follow the same rule.
  const hyperlinkThemeColor =
    runStyle.hlinkClick && runStyle.hyperlinkColor !== 'tx'
      ? ctx.theme.colorScheme.get('hlink')
      : undefined;
  if (hyperlinkThemeColor) {
    effectiveColor = hyperlinkThemeColor.startsWith('#')
      ? hyperlinkThemeColor
      : `#${hyperlinkThemeColor}`;
  }

  if (effectiveColor) {
    parts.push(`color: ${effectiveColor}`);
  } else {
    // No explicit color from run/paragraph/style: use black so text does not inherit page CSS (e.g. body { color: #e0e0e0 })
    parts.push('color: #000000');
  }

  // Text outline (a:ln on rPr) and noFill handling
  if (runStyle.textNoFill || runStyle.textOutlineWidth) {
    const strokeW = runStyle.textOutlineWidth ?? 0.75;
    if (runStyle.textNoFill && runStyle.textOutlineGradientCss) {
      // Ghost text: no fill + gradient outline → show outline fading via mask
      const outlineColor = '#ffffff'; // base stroke color (gradient applied via mask)
      parts.push('color: transparent');
      parts.push(`-webkit-text-stroke-width: ${strokeW}px`);
      parts.push(`-webkit-text-stroke-color: ${outlineColor}`);
      parts.push('paint-order: stroke fill');
      const maskGrad = runStyle.textOutlineGradientCss;
      parts.push(`mask-image: ${maskGrad}`);
      parts.push(`-webkit-mask-image: ${maskGrad}`);
    } else if (runStyle.textNoFill && runStyle.textOutlineColor) {
      // Ghost text with solid outline
      parts.push('color: transparent');
      parts.push(`-webkit-text-stroke-width: ${strokeW}px`);
      parts.push(`-webkit-text-stroke-color: ${runStyle.textOutlineColor}`);
      parts.push('paint-order: stroke fill');
    } else if (runStyle.textNoFill) {
      // noFill with no outline — invisible text (but keep space)
      parts.push('color: transparent');
    } else if (runStyle.textOutlineColor) {
      // Outline with normal fill
      parts.push(`-webkit-text-stroke-width: ${strokeW}px`);
      parts.push(`-webkit-text-stroke-color: ${runStyle.textOutlineColor}`);
      parts.push('paint-order: stroke fill');
    }
  }

  // Font family: explicit run rPr > cellTextFontFamily (table style) > inherited > theme fallback
  const hasExplicitRunFont =
    run.properties?.child('latin').exists() ||
    run.properties?.child('ea').exists() ||
    run.properties?.child('cs').exists();
  const effectiveFont = hasExplicitRunFont
    ? runStyle.fontFamily
    : (options?.cellTextFontFamily ?? runStyle.fontFamily);
  if (effectiveFont) {
    parts.push(`font-family: ${effectiveFont}`);
  } else {
    // Fallback to theme minor font
    const fallback = ctx.theme.minorFont.latin || ctx.theme.minorFont.ea;
    if (fallback) {
      parts.push(`font-family: ${fallback}`);
    }
  }

  // Character spacing (a:spc) — compact/tracking in points
  if (runStyle.letterSpacingPt !== undefined) {
    parts.push(`letter-spacing: ${runStyle.letterSpacingPt}pt`);
  }
  // Kerning (a:kern): val = min font size (pt) to kern; 0 = always kern
  if (runStyle.kern !== undefined) {
    const effectivePt = runStyle.fontSize || 12;
    parts.push(`font-kerning: ${effectivePt >= runStyle.kern ? 'normal' : 'none'}`);
  }

  // Text capitalization (a:rPr@cap)
  if (runStyle.cap === 'all') {
    parts.push('text-transform: uppercase');
  } else if (runStyle.cap === 'small') {
    parts.push('font-variant: small-caps');
  }

  // Baseline shift (superscript/subscript)
  if (runStyle.baseline !== undefined && runStyle.baseline !== 0) {
    // OOXML baseline is in 1000ths of percent; positive = superscript, negative = subscript
    const shiftPct = runStyle.baseline / 1000;
    parts.push(`vertical-align: ${shiftPct}%`);
    // PowerPoint renders ANY baseline-shifted (super/subscript) run at a reduced
    // size, regardless of how small the shift is. Some decks abuse a tiny shift
    // (e.g. baseline=5000 → 5%) together with an inflated sz to fake normal text
    // (e.g. sz=2000 with baseline=5000, which PowerPoint shows at ~0.65 = 13pt).
    // Shrinking only from |shift|≥20% on would show such text at 20pt.
    parts.push(`font-size: ${fontSize * 0.65}pt`);
  }

  if (runStyle.textShadowCss) {
    parts.push(`text-shadow: ${runStyle.textShadowCss}`);
  }

  return parts.join(';') + (parts.length ? ';' : '');
}

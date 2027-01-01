/**
 * Math serializer — converts MathNodeData into a Math element with LaTeX.
 *
 * Pipeline: OMML XML → normalizeOmmlXml (surrogate-safe Unicode normalization)
 *         → omml2mathml (MathML DOM) → mathml-to-latex (LaTeX string)
 *         → postProcessLatex (clean up remaining Unicode / HTML entities)
 */

import type { MathNodeData } from '../model/nodes/MathNode';
import type { RenderContext } from './RenderContext';
import type { Math as MathElement } from '../adapter/types';
import { resolveMediaToUrl } from '../utils/mediaWebConvert';
import { resolveMediaPath } from '../utils/media';
import { resolveColorToCss } from './StyleResolver';
import { ommlToLatexJs } from '../utils/ommlToLatex';
import { parseDocxMathContent } from '../utils/eqFieldParser';
import { equationNativeToLatex } from '../utils/mtef';
import JSZip from 'jszip';
import * as CFB from 'cfb';

const PX_TO_PT = 0.75;

function pxToPt(px: number): number {
  return Number((px * PX_TO_PT).toFixed(4));
}

/**
 * Resolve fallback image from the mc:Fallback branch blipFill embed.
 */
async function resolveFallbackImage(
  embed: string | undefined,
  ctx: RenderContext,
): Promise<string> {
  if (!embed) return '';
  const rel = ctx.slide.rels.get(embed);
  if (!rel) return '';
  const mediaPath = resolveMediaPath(rel.target);
  const data = ctx.presentation.media.get(mediaPath);
  if (!data) return '';
  return resolveMediaToUrl(mediaPath, data, ctx);
}

/**
 * Resolve an embedded .docx package from the slide's rels + presentation embeddings.
 * Returns the word/document.xml content string, or null.
 */
/**
 * Resolve an `Equation.3` / MathType OLE embedding and convert its
 * `Equation Native` stream (MTEF v3) to LaTeX. Returns null when the binary
 * is missing, not a compound file, or MTEF parsing fails — the caller then
 * falls back to the preview-picture path.
 */
function resolveOleEquationLatex(
  rId: string,
  ctx: RenderContext,
): { latex: string; plainText: string; degraded: boolean } | null {
  const rel = ctx.slide.rels.get(rId);
  if (!rel) return null;

  const fileName = rel.target.split('/').pop() || '';
  const embeddingPath = `ppt/embeddings/${fileName}`;
  const data = ctx.presentation.embeddings.get(embeddingPath);
  if (!data) return null;

  try {
    const cfb = CFB.read(data, { type: 'buffer' });
    const stream = CFB.find(cfb, 'Equation Native');
    if (!stream?.content) return null;
    const converted = equationNativeToLatex(new Uint8Array(stream.content));
    return {
      latex: converted.latex,
      plainText: converted.plainText,
      degraded: converted.degraded,
    };
  } catch (err) {
    console.warn('[mathSerializer] Equation Native MTEF→LaTeX failed:', err);
    return null;
  }
}

async function resolveOleDocxContent(rId: string, ctx: RenderContext): Promise<string | null> {
  const rel = ctx.slide.rels.get(rId);
  if (!rel) return null;

  const fileName = rel.target.split('/').pop() || '';
  const embeddingPath = `ppt/embeddings/${fileName}`;
  const data = ctx.presentation.embeddings.get(embeddingPath);
  if (!data) return null;

  try {
    const zip = await JSZip.loadAsync(data);
    const docXml = await zip.file('word/document.xml')?.async('string');
    return docXml ?? null;
  } catch {
    return null;
  }
}

/**
 * Serialize a math node to a Math element.
 */
export async function mathToElement(
  node: MathNodeData,
  ctx: RenderContext,
  _order: number,
): Promise<MathElement> {
  const order = node.xmlOrder;
  const left = pxToPt(node.position.x);
  const top = pxToPt(node.position.y);
  const width = pxToPt(node.size.w);
  const height = pxToPt(node.size.h);

  let latex = '';
  let plainText = node.plainText || '';

  // Resolve the formula's base color first so mixed-color OMML expressions can
  // emit inline \textcolor overrides relative to that element color.
  const color =
    node.colorNode && node.colorNode.exists() ? resolveColorToCss(node.colorNode, ctx) : undefined;

  let mtefDegraded = false;
  if (node.oleEquationRId) {
    // Equation.3 / MathType OLE: `Equation Native` MTEF v3 → LaTeX
    const converted = resolveOleEquationLatex(node.oleEquationRId, ctx);
    if (converted) {
      latex = converted.latex;
      plainText = converted.plainText || plainText;
      mtefDegraded = converted.degraded;
    }
  } else if (node.oleDocxRId) {
    // OLE Word.Document with EQ field math
    const docXml = await resolveOleDocxContent(node.oleDocxRId, ctx);
    if (docXml) {
      const content = parseDocxMathContent(docXml);
      latex = content.latex;
      plainText = content.plainText || plainText;
    }
  } else {
    // One OMML node per paragraph. Convert each to LaTeX; when a box holds
    // several of them, stack them as multiple
    // display lines via KaTeX's `gathered` env so every line survives — the
    // old code only kept the first.
    const xmls =
      node.ommlXmls && node.ommlXmls.length > 0
        ? node.ommlXmls
        : node.ommlXml
          ? [node.ommlXml]
          : [];
    const lines = xmls
      .map((xml) => ommlToLatexJs(xml, { defaultColor: color }))
      .map((s) => s.trim())
      .filter(Boolean);
    if (lines.length === 1) {
      latex = lines[0];
    } else if (lines.length > 1) {
      latex = `\\begin{gathered}${lines.join(' \\\\ ')}\\end{gathered}`;
    }
  }

  const picBase64 = await resolveFallbackImage(node.fallbackBlipEmbed, ctx);

  return {
    type: 'math',
    color,
    left,
    top,
    width,
    height,
    latex,
    picBase64,
    order,
    text: plainText || undefined,
    ...(mtefDegraded ? { degraded: true } : {}),
  };
}

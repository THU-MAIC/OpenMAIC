import { isAllowedExternalUrl } from '../utils/urlSafety';
import type { RenderContext } from './RenderContext';

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1).toLowerCase();

/** The 0-based page a click goes to, for "a page of this deck", "first page" and the like. */
function targetPage(action: string, rId: string | undefined, ctx: RenderContext): number {
  const pages = ctx.presentation.slides;
  if (action === 'ppaction://hlinksldjump') {
    // The number in the file name is not the position of the page.
    const target = rId ? ctx.slide.rels.get(rId)?.target : undefined;
    return target ? pages.findIndex((page) => fileName(page.slidePath) === fileName(target)) : -1;
  }
  switch (/^ppaction:\/\/hlinkshowjump\?jump=(\w+)$/i.exec(action)?.[1].toLowerCase()) {
    case 'firstslide':
      return 0;
    case 'lastslide':
      return pages.length - 1;
    case 'nextslide':
      return ctx.slide.index + 1;
    case 'previousslide':
      return ctx.slide.index - 1;
    default:
      return -1;
  }
}

/**
 * Where a hyperlink of a shape, a picture or a run of text goes: a web address,
 * or `#slide-<n>` for the n-th page of the deck. Undefined when it goes nowhere.
 */
export function resolveHyperlink(
  link: { action?: string; rId?: string } | undefined,
  ctx: RenderContext,
): string | undefined {
  if (!link) return undefined;
  if (link.action?.startsWith('ppaction://')) {
    const page = targetPage(link.action, link.rId, ctx);
    return page >= 0 && page < ctx.presentation.slides.length ? `#slide-${page + 1}` : undefined;
  }
  const rel = link.rId ? ctx.slide.rels.get(link.rId) : undefined;
  return rel?.targetMode === 'External' && isAllowedExternalUrl(rel.target)
    ? rel.target
    : undefined;
}

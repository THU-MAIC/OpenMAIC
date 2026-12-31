import { postProcessInteractiveHtml } from '@openmaic/generation/browser';
import { ErrorCodes, parse, type DefaultTreeAdapterTypes } from 'parse5';
import { collectCssAssetReferences } from '@/lib/export/css-asset-parser';
import { CourseTaskError } from '@/lib/server/sessions/course-task-types';

const blockedTags = new Set(
  'a area base link form iframe frame frameset object embed template portal fencedframe img image picture feimage source track video audio foreignobject animate set animatemotion animatetransform'.split(
    ' ',
  ),
);
const blockedAttrs = new Set(
  'src srcset href poster srcdoc action formaction ping background http-equiv manifest'.split(' '),
);

function refuse(): never {
  throw new CourseTaskError('TASK_FORBIDDEN');
}

function checkCss(css: string, inline = false) {
  // The shared inventory handles imports and url(). Keep escaped identifiers
  // and image functions that can use bare strings out of this subset.
  if (/\\|(?:image-set|image|src)\(/i.test(css)) refuse();
  for (const ref of collectCssAssetReferences(css, inline ? 'declaration-list' : 'stylesheet')) {
    if (ref.kind !== 'css-url' || !ref.url.startsWith('#')) refuse();
  }
}

/**
 * Check declarative inputs only. Script is untrusted code, never evaluated or
 * classified here. Both preview and playback must enforce isolation at runtime.
 */
export function checkScriptedHtml(html: unknown): 'interactive-script-format' | undefined {
  if (typeof html !== 'string') refuse();
  let malformed = false;
  const document = parse(html, {
    onParseError(error) {
      if (error.code !== ErrorCodes.missingDoctype) malformed = true;
    },
  });
  let active = false;
  function visit(node: DefaultTreeAdapterTypes.ChildNode, depth: number) {
    if (!('tagName' in node)) return;
    const tag = node.tagName.toLowerCase();
    if (depth > 64 || blockedTags.has(tag)) refuse();
    for (const { name, value } of node.attrs) {
      if (blockedAttrs.has(name)) refuse();
      if (name === 'style') checkCss(value, true);
      if (
        name === 'type' &&
        tag === 'script' &&
        !/^(?:text\/javascript|application\/javascript)?$/i.test(value.trim())
      )
        refuse();
      if (/^(?:clip-path|cursor|fill|filter|marker(?:-start|-mid|-end)?|mask|stroke)$/.test(name))
        checkCss(name + ':' + value, true);
    }
    if (tag === 'style' || tag === 'script') {
      const text = node.childNodes.map((child) => ('value' in child ? child.value : '')).join('');
      if (tag === 'style') checkCss(text);
      else if (text.trim()) active = true;
    }
    for (const child of node.childNodes) visit(child, depth + 1);
  }
  for (const node of document.childNodes) visit(node, 0);
  // Rendering may add library dependencies for math or rewrite an asset URL.
  if (postProcessInteractiveHtml(html) !== html) refuse();
  return active && !malformed ? undefined : 'interactive-script-format';
}

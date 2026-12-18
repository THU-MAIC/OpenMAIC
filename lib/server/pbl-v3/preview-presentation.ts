import { isDeepStrictEqual } from 'node:util';
import { parse as parseScript, type AnyNode } from 'acorn';
import { html, parse, serializeOuter, type DefaultTreeAdapterTypes } from 'parse5';

// Canvas renderers may keep their palette in JS. Compare the exact source
// slices around hex literals in colors: { … }, including all keys and logic.
function scriptParts(source: string, module: boolean) {
  const parts: string[] = [];
  let offset = 0;
  function visit(candidate: unknown) {
    if (Array.isArray(candidate)) return candidate.forEach(visit);
    if (!candidate || typeof candidate !== 'object' || !('type' in candidate)) return;
    const node = candidate as AnyNode;
    if (
      node.type === 'Property' &&
      !node.computed &&
      node.key.type === 'Identifier' &&
      node.key.name === 'colors' &&
      node.value.type === 'ObjectExpression'
    ) {
      for (const prop of node.value.properties) {
        if (
          prop.type === 'Property' &&
          prop.value.type === 'Literal' &&
          typeof prop.value.value === 'string' &&
          /^#[0-9a-f]{6}$/i.test(prop.value.value)
        ) {
          parts.push(source.slice(offset, prop.value.start));
          offset = prop.value.end;
        }
      }
      return;
    }
    Object.values(node).forEach(visit);
  }
  if (source.includes('colors')) {
    visit(parseScript(source, { ecmaVersion: 'latest', sourceType: module ? 'module' : 'script' }));
  }
  parts.push(source.slice(offset));
  return parts;
}

// Keep forms, embedded data, event handlers and DOM structure intact. Only
// ordinary display text can vary. Foreign content and templates stay opaque.
function structure(parent: DefaultTreeAdapterTypes.ParentNode): unknown[] {
  const copy =
    'tagName' in parent &&
    /^(title|h[1-6]|p|span|label|button|small|strong|em)$/.test(parent.tagName);
  const formatting = 'tagName' in parent && ['head', 'body', 'html'].includes(parent.tagName);
  const result: unknown[] = [];
  for (const node of parent.childNodes) {
    if ('value' in node) {
      if (!copy && (!formatting || node.value.trim())) result.push(['text', node.value]);
    } else if (
      !('tagName' in node) ||
      node.namespaceURI !== html.NS.HTML ||
      node.tagName === 'template'
    ) {
      result.push(['opaque', serializeOuter(node)]);
    } else if (node.tagName === 'style') {
      if (node.attrs.length) result.push(['style', node.attrs]);
    } else if (node.tagName === 'script') {
      const type = node.attrs.find((a) => a.name === 'type')?.value ?? '';
      const source = node.childNodes.map((child) => ('value' in child ? child.value : '')).join('');
      const code = ['', 'module', 'text/javascript', 'application/javascript'].includes(type)
        ? scriptParts(source, type === 'module')
        : [source];
      result.push(['script', node.attrs, code]);
    } else {
      result.push([node.tagName, node.attrs.filter((a) => a.name !== 'style'), structure(node)]);
    }
  }
  return result;
}

/** Called only after the rest of both verified project sources matched. */
export function samePreviewBehavior(before: string, after: string): boolean {
  if (before === after) return true;
  try {
    return isDeepStrictEqual(structure(parse(before)), structure(parse(after)));
  } catch {
    // A document we cannot compare safely must start a separate study.
    return false;
  }
}

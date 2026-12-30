import { parse, type Node, type CallExpression } from 'acorn';
import {
  extractScriptElements,
  isExecutableClassicInline,
} from './interactive-script-validator.js';

// Stored with the page so playback, export and question-time sampling see the same HTML.
const publisher = `window.publishState ??= function publishState(observation) {
  const root = document.getElementById('experiment');
  if (!root) return;
  try {
    const raw = JSON.stringify(observation);
    if (typeof raw !== 'string' || new TextEncoder().encode(raw).length > 32768)
      throw new Error('Invalid state publication');
    let node = root.querySelector('script[type="application/json"][data-maic-observation]');
    if (!node) {
      node = document.createElement('script');
      node.type = 'application/json';
      node.setAttribute('data-maic-observation', '');
      root.appendChild(node);
    }
    node.textContent = raw;
  } catch {
    root.querySelectorAll('script[type="application/json"][data-maic-observation]').forEach(node => node.remove());
  }
};`;

// A declaration, alias, guarded fallback or property access may belong to a
// page-defined publisher. Only supply a writer for unambiguous direct calls.
function usesPublisher(node: Node, parent?: Node): 'call' | 'custom' | undefined {
  if (node.type === 'Identifier' && 'name' in node && node.name === 'publishState') {
    return parent?.type === 'CallExpression' && 'callee' in parent && parent.callee === node
      ? 'call'
      : 'custom';
  }
  if (node.type === 'Literal' && 'value' in node && node.value === 'publishState') return 'custom';
  // Only a direct call on a browser global counts. Still inspect arguments
  // for custom bindings, and leave assignments and fallback guards alone.
  if (node.type === 'CallExpression') {
    const { callee, arguments: args } = node as CallExpression;
    if (
      callee.type === 'MemberExpression' &&
      !callee.computed &&
      callee.object.type === 'Identifier' &&
      ['window', 'self', 'globalThis'].includes(callee.object.name) &&
      callee.property.type === 'Identifier' &&
      callee.property.name === 'publishState'
    ) {
      return args.some((arg) => usesPublisher(arg, node) === 'custom') ? 'custom' : 'call';
    }
  }
  let found: 'call' | undefined;
  for (const child of Object.values(node)) {
    if (!child || typeof child !== 'object') continue;
    for (const item of Array.isArray(child) ? child : [child]) {
      if (!item?.type) continue;
      const usage = usesPublisher(item, node);
      if (usage === 'custom') return usage;
      if (usage) found = usage;
    }
  }
  return found;
}

function firstUnboundCall(html: string): number | undefined {
  if (!html.includes('publishState')) return;
  let firstCall: number | undefined;
  for (const script of extractScriptElements(html, true)) {
    if (
      !script.executable ||
      script.attributes.has('src') ||
      !script.source.includes('publishState')
    )
      continue;
    const isModule = script.attributes.get('type')?.trim().toLowerCase() === 'module';
    if (!isModule && !isExecutableClassicInline(script)) continue;
    try {
      const usage = usesPublisher(
        parse(script.source, { ecmaVersion: 'latest', sourceType: isModule ? 'module' : 'script' }),
      );
      if (usage === 'custom') return;
      if (usage === 'call') firstCall ??= script.start;
    } catch {
      // Unsupported syntax is not evidence that a helper is missing.
      return;
    }
  }
  return firstCall;
}

/** Authoring only. Do not change stored pages during playback or export. */
export function installInteractivePublisher(html: string, previousHtml?: string): string {
  const firstCall = firstUnboundCall(html);
  if (firstCall === undefined || firstCall < 0) return html;
  // Never activate a previously dormant projection during a legacy edit.
  // Parsing both documents also distinguishes a removed writer from one
  // that was always missing, regardless of line endings.
  if (previousHtml && firstUnboundCall(previousHtml) !== undefined) return html;
  return (
    html.slice(0, firstCall) +
    '<script data-maic-publisher>' +
    publisher +
    '</script>' +
    html.slice(firstCall)
  );
}

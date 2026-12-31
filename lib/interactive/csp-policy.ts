import { parse, type DefaultTreeAdapterTypes } from 'parse5';

/** Sources a scripted page may use in each CSP directive without reaching the network. */
export const SAFE_CSP_SOURCES: Record<string, readonly string[]> = {
  'default-src': ["'none'"],
  'connect-src': ["'none'"],
  'img-src': ["'none'", 'data:', 'blob:'],
  'media-src': ["'none'", 'data:', 'blob:'],
  'font-src': ["'none'", 'data:'],
  'script-src': ["'none'", "'unsafe-inline'", "'unsafe-eval'", "'wasm-unsafe-eval'"],
  'script-src-elem': ["'none'", "'unsafe-inline'", "'unsafe-eval'", "'wasm-unsafe-eval'"],
  'script-src-attr': ["'none'", "'unsafe-inline'", "'unsafe-eval'", "'wasm-unsafe-eval'"],
  'style-src': ["'none'", "'unsafe-inline'"],
  'style-src-elem': ["'none'", "'unsafe-inline'"],
  'style-src-attr': ["'none'", "'unsafe-inline'"],
  'frame-src': ["'none'"],
  'child-src': ["'none'"],
  // worker-src falls back to script-src, whose inline keywords load no URL.
  'worker-src': ["'none'", "'unsafe-inline'", "'unsafe-eval'", "'wasm-unsafe-eval'"],
  'object-src': ["'none'"],
  'manifest-src': ["'none'"],
  'prefetch-src': ["'none'"],
  'form-action': ["'none'"],
  'base-uri': ["'none'"],
};

/** CSP fallback chains: the first listed directive that the policy sets governs. */
export const CSP_FALLBACKS: Record<string, readonly string[]> = {
  'default-src': ['default-src'],
  'connect-src': ['connect-src', 'default-src'],
  'img-src': ['img-src', 'default-src'],
  'media-src': ['media-src', 'default-src'],
  'font-src': ['font-src', 'default-src'],
  'script-src': ['script-src', 'default-src'],
  'script-src-elem': ['script-src-elem', 'script-src', 'default-src'],
  'script-src-attr': ['script-src-attr', 'script-src', 'default-src'],
  'style-src': ['style-src', 'default-src'],
  'style-src-elem': ['style-src-elem', 'style-src', 'default-src'],
  'style-src-attr': ['style-src-attr', 'style-src', 'default-src'],
  'frame-src': ['frame-src', 'child-src', 'default-src'],
  'child-src': ['child-src', 'default-src'],
  'worker-src': ['worker-src', 'child-src', 'script-src', 'default-src'],
  'object-src': ['object-src', 'default-src'],
  'manifest-src': ['manifest-src', 'default-src'],
  'prefetch-src': ['prefetch-src', 'default-src'],
  // Neither directive inherits default-src; both must be set explicitly.
  'form-action': ['form-action'],
  'base-uri': ['base-uri'],
};

/**
 * First occurrence of each directive; CSP ignores later duplicates. Tokens
 * split on ASCII whitespace only, as browsers do: a Unicode space stays inside
 * its token, so the directive never matches what this parser accepts.
 */
export function parseCspPolicy(policy: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const part of policy.split(';')) {
    const [name, ...sources] = part.split(/[\t\n\f\r ]+/).filter(Boolean);
    if (!name) continue;
    const key = name.toLowerCase();
    if (!directives.has(key))
      directives.set(
        key,
        sources.map((source) => source.toLowerCase()),
      );
  }
  return directives;
}

/** Every policy must block each directive, since the browser intersects them. */
export function cspPolicyBlocksNetwork(policy: string): boolean {
  const directives = parseCspPolicy(policy);
  if (directives.has('report-uri') || directives.has('report-to')) return false;
  return Object.keys(SAFE_CSP_SOURCES).every((name) => {
    const chain = CSP_FALLBACKS[name]!;
    const governing = chain.find((candidate) => directives.has(candidate));
    if (!governing) return false;
    return directives.get(governing)!.every((source) => SAFE_CSP_SOURCES[name]!.includes(source));
  });
}

export function cspPoliciesBlockNetwork(policies: readonly string[]): boolean {
  return policies.length > 0 && policies.every(cspPolicyBlocksNetwork);
}

function isElementNode(
  node: DefaultTreeAdapterTypes.ChildNode,
): node is DefaultTreeAdapterTypes.Element {
  return !node.nodeName.startsWith('#');
}

const HEAD_CONTENT_TAGS = new Set(['script', 'style', 'link']);

/** CSP policies from the document's head, as the browser decodes them. Null when
 * script, style or link content appears before the first policy: a meta policy
 * only takes effect once parsed. Shared by the server validator and the player. */
export function headCspPolicies(html: string): string[] | null {
  const document = parse(html);
  const htmlElement = document.childNodes.find(
    (node): node is DefaultTreeAdapterTypes.Element =>
      isElementNode(node) && node.tagName === 'html',
  );
  const head = htmlElement?.childNodes.find(
    (node): node is DefaultTreeAdapterTypes.Element =>
      isElementNode(node) && node.tagName === 'head',
  );
  if (!head) return [];
  const policies: string[] = [];
  let premature = false;
  const visit = (node: DefaultTreeAdapterTypes.ChildNode) => {
    if (!isElementNode(node) || premature) return;
    const element = node;
    if (element.tagName === 'meta') {
      const attrs = element.attrs;
      const equiv = attrs.find((attr) => attr.name === 'http-equiv');
      const content = attrs.find((attr) => attr.name === 'content');
      if (equiv?.value.toLowerCase() === 'content-security-policy' && content !== undefined)
        policies.push(...content.value.split(','));
      return;
    }
    if (HEAD_CONTENT_TAGS.has(element.tagName) && policies.length === 0) {
      premature = true;
      return;
    }
    if (HEAD_CONTENT_TAGS.has(element.tagName)) return;
    if ('childNodes' in element) element.childNodes.forEach(visit);
  };
  head.childNodes.forEach(visit);
  return premature ? null : policies;
}

/** Whether the page carries its own network-blocking CSP, the pages the
 * unattended validator accepts. */
export function cspBlocksPageNetwork(html: string): boolean {
  const policies = headCspPolicies(html);
  return policies !== null && cspPoliciesBlockNetwork(policies);
}

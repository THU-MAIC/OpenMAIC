import { cspBlocksPageNetwork } from './csp-policy';

/** Marker on the sandboxed page frame inside a fence wrapper. */
export const FENCED_PAGE_FRAME_SELECTOR = 'iframe[data-maic-page]';

/** Pages the unattended validator accepts load inside a fence wrapper. Uses the
 * same parse5 extraction as the validator so both agree on every document. */
export function isFencedScriptedPage(html: string): boolean {
  return cspBlocksPageNetwork(html);
}

/**
 * The wrapper inherits into its srcdoc child, so it repeats only the
 * directives an approved page may already use, with frame-src narrowed to
 * inline documents. The browser applies frame-src of the embedding document
 * to the child's navigations, which blocks egress through `location`.
 */
const FENCE_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data:; style-src 'unsafe-inline' data:; img-src data: blob:; media-src data: blob:; font-src data:; frame-src data: blob:; worker-src 'none'; form-action 'none'; base-uri 'none'";

// Messages the page posts to `parent` land in the wrapper; relay both ways so
// the host keeps talking to the wrapper frame as if it were the page itself.
const RELAY = `(function () {
  var frame = document.querySelector(${JSON.stringify(FENCED_PAGE_FRAME_SELECTOR)});
  if (!frame) return;
  window.addEventListener('message', function (event) {
    if (event.source === frame.contentWindow) {
      if (window.parent !== window) window.parent.postMessage(event.data, '*');
    } else if (event.source === window.parent) {
      if (frame.contentWindow) frame.contentWindow.postMessage(event.data, '*');
    }
  });
})();`;

export const INTERACTIVE_PAGE_SANDBOX = 'allow-scripts allow-forms';
export const INTERACTIVE_PAGE_SANDBOX_WITH_POPUPS = 'allow-scripts allow-forms allow-popups';

export interface InteractivePageFrame {
  readonly srcDoc: string;
  readonly sandbox: string;
}

/** The single srcDoc/sandbox decision every interactive renderer uses. Pages
 * accepted by the network-blocking CSP check mount inside the fence without
 * popups; other pages keep the legacy sandbox. `fenced` must be decided from
 * the authored HTML (`isFencedScriptedPage`): our own shims and asset
 * processing inject head content before the authored CSP meta, so a processed
 * document can no longer be classified. */
export function interactivePageFrame(html: string, fenced: boolean): InteractivePageFrame {
  return fenced
    ? { srcDoc: fencedPageDocument(html), sandbox: INTERACTIVE_PAGE_SANDBOX }
    : { srcDoc: html, sandbox: INTERACTIVE_PAGE_SANDBOX_WITH_POPUPS };
}

const FENCE_FRAME_OPEN = '<iframe data-maic-page sandbox="allow-scripts allow-forms" srcdoc="';

/** The authored page inside a fence wrapper, or the input when it is not wrapped. */
export function unwrapFencedPageDocument(html: string): string {
  const open = html.indexOf(FENCE_FRAME_OPEN);
  if (open < 0) return html;
  const start = open + FENCE_FRAME_OPEN.length;
  const end = html.indexOf('"', start);
  if (end < 0) return html;
  return html.slice(start, end).replaceAll('&quot;', '"').replaceAll('&amp;', '&');
}

/** Whether `srcDoc` is already a fence wrapper document. */
export function isFencedPageDocument(html: string): boolean {
  return html.includes(FENCE_FRAME_OPEN);
}

/** Sandbox for a prepared standalone document: fence wrappers drop popups. */
export function fencedPageSandbox(html: string): string {
  return isFencedPageDocument(html)
    ? INTERACTIVE_PAGE_SANDBOX
    : INTERACTIVE_PAGE_SANDBOX_WITH_POPUPS;
}

/** Trusted wrapper document that hosts the page in a nested sandboxed frame. */
export function fencedPageDocument(html: string): string {
  const escaped = html.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  return `<!doctype html>
<html><head><meta http-equiv="Content-Security-Policy" content="${FENCE_CSP}"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style></head><body>${FENCE_FRAME_OPEN}${escaped}"></iframe><script>${RELAY}</script></body></html>`;
}

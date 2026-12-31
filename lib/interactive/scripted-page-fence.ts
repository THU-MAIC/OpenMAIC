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
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; frame-src data: blob:; form-action 'none'; base-uri 'none'";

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

/** Trusted wrapper document that hosts the page in a nested sandboxed frame. */
export function fencedPageDocument(html: string): string {
  const escaped = html.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  return `<!doctype html>
<html><head><meta http-equiv="Content-Security-Policy" content="${FENCE_CSP}"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><iframe data-maic-page sandbox="allow-scripts allow-forms" srcdoc="${escaped}"></iframe><script>${RELAY}</script></body></html>`;
}

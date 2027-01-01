// @vitest-environment jsdom
import { describe, expect, test } from 'vitest';
import { cspBlocksPageNetwork } from '@/lib/interactive/csp-policy';
import {
  fencedPageDocument,
  FENCED_PAGE_FRAME_SELECTOR,
  INTERACTIVE_PAGE_SANDBOX,
  INTERACTIVE_PAGE_SANDBOX_WITH_POPUPS,
  interactivePageFrame,
  isFencedScriptedPage,
  unwrapFencedPageDocument,
} from '@/lib/interactive/scripted-page-fence';

const restrictive =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
const page = (policy: string) =>
  `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"></head><body><script>1</script></body></html>`;

describe('isFencedScriptedPage', () => {
  test('fences a page whose CSP blocks network access', () => {
    expect(isFencedScriptedPage(page(restrictive))).toBe(true);
  });

  test('agrees with the server extractor when noscript precedes the policy', () => {
    const html = `<html><head><noscript>Enable JavaScript</noscript><meta http-equiv="Content-Security-Policy" content="${restrictive}"></head><body></body></html>`;
    expect(isFencedScriptedPage(html)).toBe(cspBlocksPageNetwork(html));
  });

  test('leaves pages without a network-blocking CSP unfenced', () => {
    expect(isFencedScriptedPage('<p>plain</p>')).toBe(false);
    expect(isFencedScriptedPage(page("default-src 'self'"))).toBe(false);
    expect(
      isFencedScriptedPage(
        '<html><head><script>1</script><meta http-equiv="Content-Security-Policy" content="' +
          restrictive +
          '"></head></html>',
      ),
    ).toBe(false);
  });
});

describe('fencedPageDocument', () => {
  const html = `<script>parent.postMessage("a&b", "*")</script>`;
  const wrapper = fencedPageDocument(html);
  const doc = new DOMParser().parseFromString(wrapper, 'text/html');

  test('serves the page from a nested sandboxed frame without popups', () => {
    const frame = doc.querySelector<HTMLIFrameElement>(FENCED_PAGE_FRAME_SELECTOR);
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(frame?.getAttribute('srcdoc')).toBe(html);
  });

  test('restricts child navigations with frame-src while repeating allowed sources', () => {
    const meta = doc.querySelector('meta[http-equiv="Content-Security-Policy"]');
    const policy = meta?.getAttribute('content') ?? '';
    expect(policy).toContain('frame-src data: blob:');
    expect(policy).toContain("default-src 'none'");
    // Inline assets (KaTeX scripts and styles) arrive as data: URLs.
    expect(policy).toContain("script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data:");
    expect(policy).toContain("style-src 'unsafe-inline' data:");
    expect(policy).toContain("worker-src 'none'");
    expect(policy).not.toContain('https:');
    expect(policy).not.toContain('report-');
  });

  test('relays messages between the host and the nested frame', () => {
    expect(wrapper).toContain('window.parent.postMessage');
    expect(wrapper).toContain('frame.contentWindow.postMessage');
  });
});

describe('interactivePageFrame', () => {
  test('fences a CSP-approved page and drops popups', () => {
    const html = page(restrictive);
    const frame = interactivePageFrame(html, true);
    expect(frame.srcDoc).toBe(fencedPageDocument(html));
    expect(frame.sandbox).toBe(INTERACTIVE_PAGE_SANDBOX);
    expect(frame.sandbox).not.toContain('allow-popups');
  });

  test('returns other pages unchanged', () => {
    const html = '<p>plain</p>';
    expect(interactivePageFrame(html, false)).toEqual({
      srcDoc: html,
      sandbox: INTERACTIVE_PAGE_SANDBOX_WITH_POPUPS,
    });
  });

  test('unwraps the authored page from a fence wrapper', () => {
    const html = page(restrictive);
    expect(unwrapFencedPageDocument(fencedPageDocument(html))).toBe(html);
    expect(unwrapFencedPageDocument(html)).toBe(html);
  });
});

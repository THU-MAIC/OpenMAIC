// @vitest-environment jsdom
import { describe, expect, test } from 'vitest';
import { cspBlocksPageNetwork } from '@/lib/interactive/csp-policy';
import {
  fencedPageDocument,
  FENCED_PAGE_FRAME_SELECTOR,
  isFencedScriptedPage,
} from '@/lib/interactive/scripted-page-fence';
import { useInteractiveIframePool } from '@/lib/store/interactive-iframe-pool';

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
    expect(policy).toContain("script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'");
    expect(policy).not.toContain('report-');
  });

  test('relays messages between the host and the nested frame', () => {
    expect(wrapper).toContain('window.parent.postMessage');
    expect(wrapper).toContain('frame.contentWindow.postMessage');
  });
});

describe('pool entry', () => {
  test('marks CSP-approved pages as fenced', () => {
    useInteractiveIframePool.getState().reset();
    useInteractiveIframePool.getState().mount('s1', { sourceHtml: page(restrictive) });
    useInteractiveIframePool.getState().mount('s2', { sourceHtml: '<p>plain</p>' });
    expect(useInteractiveIframePool.getState().entries.s1.fenced).toBe(true);
    expect(useInteractiveIframePool.getState().entries.s2.fenced).toBe(false);
  });
});

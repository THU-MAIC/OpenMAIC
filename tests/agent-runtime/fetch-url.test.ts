/**
 * fetch_url engine tests — ported from the reference product's
 * tests/agent-runtime/fetch-url.test.ts.
 *
 * The strict-fetch path's security core is exercised here (private-IP literal
 * spellings, unsafe DNS answer sets, userinfo/nonstandard ports, redirect
 * revalidation), together with the bounded download, pages that are not an
 * article, the HTML→markdown golden case, the PDF provider chain, and abort
 * handling. The tool-level trust-gate refusal and persistence round-trip are
 * in fetch-url-tool.test.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';

import { getDocumentExtractorProvider, type DocumentArtifact } from '@/lib/document';
import {
  assertSafeLookupAddresses,
  extractHtmlToMarkdown,
  fetchAndExtractUrl,
  normalizeUntrustedText,
} from '@/lib/server/agent-runtime/fetch-url';
import { normalizeUrlForStrictFetch } from '@/lib/server/ssrf-guard';

const dispatcher = {} as never;
const chineseFixture = readFileSync(
  resolve(process.cwd(), 'tests/fixtures/fetch-url/chinese-article.html'),
  'utf8',
);

function pdfArtifact(providerId: string, text: string): DocumentArtifact {
  return {
    metadata: { fileName: 'fetched.pdf', mimeType: 'application/pdf', providerId },
    blocks: [{ id: 'block-1', type: 'markdown', text }],
    assets: [],
  };
}

async function pdfBytes(pageCount = 1): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (let page = 0; page < pageCount; page += 1) pdf.addPage();
  return Buffer.from(await pdf.save());
}

afterEach(() => vi.restoreAllMocks());

describe('fetch_url network and extraction', () => {
  it.each([
    'http://127.0.0.1',
    'http://2130706433',
    'http://0177.0.0.1',
    'http://[::1]',
    'http://[::ffff:127.0.0.1]',
    'http://100.100.100.200',
    'http://[fd00:ec2::254]',
    'http://metadata.google.internal',
  ])('rejects private IP literal spelling %s before lookup', (url) => {
    expect(() => normalizeUrlForStrictFetch(url)).toThrow(/private|reserved/i);
  });

  it('rejects a DNS answer set when any resolved address is unsafe', () => {
    expect(() =>
      assertSafeLookupAddresses([
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
    ).toThrow(/private|reserved/i);
  });

  it('rejects userinfo and nonstandard ports', () => {
    expect(() => normalizeUrlForStrictFetch('https://user:pass@example.com/')).toThrow(/userinfo/i);
    expect(() => normalizeUrlForStrictFetch('https://example.com:8443/')).toThrow(
      /ports 80 and 443/i,
    );
  });

  it('revalidates redirects and rejects an internal target', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location: 'http://2130706433/secret' } }),
      );
    await expect(
      fetchAndExtractUrl('https://example.com/start', { fetchImpl, dispatcher }),
    ).rejects.toThrow(/private|reserved/i);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: 'too many redirects',
      responses: Array.from(
        { length: 6 },
        () =>
          new Response(null, { status: 302, headers: { location: 'https://example.com/next' } }),
      ),
      error: /Too many redirects/,
    },
    {
      name: 'missing Location header',
      responses: [new Response(null, { status: 302 })],
      error: /no Location/,
    },
    {
      name: 'invalid Location header',
      responses: [new Response(null, { status: 302, headers: { location: 'http://[invalid' } })],
      error: /Invalid URL/i,
    },
    {
      name: 'SSRF-blocked redirect target',
      responses: [
        new Response(null, { status: 302, headers: { location: 'http://2130706433/secret' } }),
      ],
      error: /private|reserved/i,
    },
  ])('cancels redirect response bodies on failure: $name', async ({ responses, error }) => {
    const cancels: ReturnType<typeof vi.fn>[] = [];
    const tracked = responses.map((response) => {
      const cancel = vi.fn().mockResolvedValue(undefined);
      cancels.push(cancel);
      const body = new ReadableStream<Uint8Array>({ cancel });
      return new Response(body, { status: response.status, headers: response.headers });
    });
    const fetchImpl = vi.fn();
    for (const response of tracked) fetchImpl.mockResolvedValueOnce(response);

    await expect(
      fetchAndExtractUrl('https://example.com/start', { fetchImpl, dispatcher }),
    ).rejects.toThrow(error);
    expect(cancels.at(-1)).toHaveBeenCalledOnce();
  });

  it('checks every redirect target with the supplied session trust gate before fetching it', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://untrusted.example/landing' },
      }),
    );
    const isUrlAllowed = vi.fn().mockResolvedValue(false);

    await expect(
      fetchAndExtractUrl('https://trusted.example/start', {
        fetchImpl,
        dispatcher,
        isUrlAllowed,
      }),
    ).rejects.toMatchObject({ reason: 'blocked' });
    expect(isUrlAllowed).toHaveBeenCalledWith('https://untrusted.example/landing');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('streams only to the byte limit and marks the material truncated', async () => {
    const body = '正文'.repeat(300);
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(body, {
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'content-length': String(body.length * 3),
        },
      }),
    );
    const result = await fetchAndExtractUrl('https://example.com/large.txt', {
      fetchImpl,
      dispatcher,
      maxBytes: 300,
    });
    expect(result.truncated).toBe(true);
    expect(result.downloadedBytes).toBe(300);
    expect(Buffer.byteLength(result.markdown)).toBeLessThanOrEqual(300);
  });

  it('enforces an absolute body deadline against slow-drip responses', async () => {
    const body = new ReadableStream<Uint8Array>({
      async pull(stream) {
        stream.enqueue(new TextEncoder().encode('x'));
        await new Promise((resolve) => setTimeout(resolve, 8));
      },
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(body, { headers: { 'content-type': 'text/plain' } }));

    await expect(
      fetchAndExtractUrl('https://example.com/slow-drip', {
        fetchImpl,
        dispatcher,
        bodyTimeoutMs: 20,
      }),
    ).rejects.toMatchObject({ reason: 'network', message: /Timed out/ });
  });

  function fetchBody(body: string, contentType: string) {
    return fetchAndExtractUrl('https://example.com/page', {
      fetchImpl: vi
        .fn()
        .mockResolvedValue(new Response(body, { headers: { 'content-type': contentType } })),
      dispatcher,
    });
  }

  it.each([
    'Verify you are human. Complete the captcha to continue.',
    '当前环境异常。完成验证后即可继续访问。访问过于频繁。请稍后再试。',
  ])('returns the text of a verification page as it is: %s', async (body) => {
    const html = `<html><head><title>Just a moment</title><script src="/captcha.js"></script></head><body><p>${body}</p></body></html>`;
    expect(await fetchBody(html, 'text/html')).toMatchObject({
      title: 'Just a moment',
      markdown: body,
    });
    expect((await fetchBody(body, 'text/plain')).markdown).toBe(body);
  });

  it('reads a page of a few dozen characters', async () => {
    const body = 'The library is closed on Friday.';
    const html = `<html><head><title>Notice</title></head><body><p>${body}</p></body></html>`;
    expect((await fetchBody(html, 'text/html')).markdown).toBe(body);
    expect((await fetchBody(body, 'text/plain')).markdown).toBe(body);
  });

  it('refuses a page without any text', async () => {
    const html = '<html><head><title>Notice</title></head><body> </body></html>';
    await expect(fetchBody(html, 'text/html')).rejects.toMatchObject({ reason: 'empty' });
    await expect(fetchBody(' \n\t\u200b', 'text/plain')).rejects.toMatchObject({
      reason: 'empty',
    });
  });

  it('reads a long article about captchas', async () => {
    const prose =
      `This article explains captcha pages. ${'Useful detail follows. '.repeat(60)}`.trim();
    const html = `<html><head><title>About captcha</title></head><body><article><p>${prose}</p></article></body></html>`;
    expect((await fetchBody(html, 'text/html')).markdown).toBe(prose);
    expect((await fetchBody(prose, 'text/plain')).markdown).toBe(prose);
  });

  it('selects configured self-hosted MinerU for PDF extraction', async () => {
    const mineru = getDocumentExtractorProvider('mineru')!;
    const unpdf = getDocumentExtractorProvider('unpdf')!;
    const mineruExtract = vi
      .spyOn(mineru, 'extract')
      .mockResolvedValue(pdfArtifact('mineru', 'MinerU 正文'.repeat(50)));
    const unpdfExtract = vi.spyOn(unpdf, 'extract');
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response((await pdfBytes()) as unknown as BodyInit, {
        headers: { 'content-type': 'application/pdf' },
      }),
    );

    const result = await fetchAndExtractUrl('https://example.com/document.pdf', {
      fetchImpl,
      dispatcher,
      // The document slot's service: self-hosted MinerU.
      extractionServices: {
        document: {
          providerId: 'mineru',
          baseUrl: 'http://mineru.internal:8000',
          managed: true,
          userEndpoint: false,
          origin: 'configuration',
        },
      },
    });

    expect(result.markdown).toContain('MinerU 正文');
    expect(mineruExtract).toHaveBeenCalledWith(
      expect.objectContaining({ config: expect.objectContaining({ providerId: 'mineru' }) }),
    );
    expect(unpdfExtract).not.toHaveBeenCalled();
  });

  it('falls back to unpdf when no managed PDF provider is configured', async () => {
    const unpdf = getDocumentExtractorProvider('unpdf')!;
    const unpdfExtract = vi
      .spyOn(unpdf, 'extract')
      .mockResolvedValue(pdfArtifact('unpdf', 'unpdf 正文'.repeat(50)));
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response((await pdfBytes()) as unknown as BodyInit, {
        headers: { 'content-type': 'application/pdf' },
      }),
    );

    const result = await fetchAndExtractUrl('https://example.com/document.pdf', {
      fetchImpl,
      dispatcher,
      extractionServices: { document: null },
    });

    expect(result.markdown).toContain('unpdf 正文');
    expect(unpdfExtract).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ providerId: 'unpdf', textOnly: true }),
      }),
    );
  });

  it('resolves the document service lazily, only when the page is a PDF', async () => {
    const unpdf = getDocumentExtractorProvider('unpdf')!;
    vi.spyOn(unpdf, 'extract').mockResolvedValue(pdfArtifact('unpdf', 'PDF text. '.repeat(50)));
    const brokenDocumentSlot = vi.fn(async () => {
      throw new Error('document slot misconfigured');
    });
    const html = `<html><head><title>Page</title></head><body><article><p>${'Plain paragraph text. '.repeat(30)}</p></article></body></html>`;

    const page = await fetchAndExtractUrl('https://example.com/page', {
      fetchImpl: vi
        .fn()
        .mockResolvedValue(new Response(html, { headers: { 'content-type': 'text/html' } })),
      dispatcher,
      loadExtractionServices: brokenDocumentSlot,
    });
    expect(page.markdown).toContain('Plain paragraph text.');
    expect(brokenDocumentSlot).not.toHaveBeenCalled();

    const loadExtractionServices = vi.fn(async () => ({ document: null }));
    const pdf = await fetchAndExtractUrl('https://example.com/document.pdf', {
      fetchImpl: vi.fn().mockResolvedValue(
        new Response((await pdfBytes()) as unknown as BodyInit, {
          headers: { 'content-type': 'application/pdf' },
        }),
      ),
      dispatcher,
      loadExtractionServices,
    });
    expect(pdf.markdown).toContain('PDF text.');
    expect(loadExtractionServices).toHaveBeenCalledOnce();
  });

  it('limits untrusted PDFs to 50 pages before extraction', async () => {
    const input = await pdfBytes(51);
    const unpdf = getDocumentExtractorProvider('unpdf')!;
    const unpdfExtract = vi.spyOn(unpdf, 'extract').mockImplementation(async ({ buffer }) => {
      const prepared = await PDFDocument.load(buffer);
      expect(prepared.getPageCount()).toBe(50);
      return pdfArtifact('unpdf', 'bounded PDF text'.repeat(30));
    });
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(input as unknown as BodyInit, {
        headers: { 'content-type': 'application/pdf' },
      }),
    );

    const result = await fetchAndExtractUrl('https://example.com/large.pdf', {
      fetchImpl,
      dispatcher,
    });

    expect(result.truncated).toBe(true);
    expect(unpdfExtract).toHaveBeenCalledOnce();
  });

  it('caps extracted PDF text independently of the download size', async () => {
    const unpdf = getDocumentExtractorProvider('unpdf')!;
    vi.spyOn(unpdf, 'extract').mockResolvedValue(pdfArtifact('unpdf', 'x'.repeat(1_200_000)));
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response((await pdfBytes()) as unknown as BodyInit, {
        headers: { 'content-type': 'application/pdf' },
      }),
    );

    const result = await fetchAndExtractUrl('https://example.com/text-bomb.pdf', {
      fetchImpl,
      dispatcher,
    });

    expect(result.markdown).toHaveLength(1_000_000);
    expect(result.truncated).toBe(true);
  });

  it('extracts a sub-500-character Chinese article because charThreshold is 200', () => {
    const result = extractHtmlToMarkdown(chineseFixture, 'https://example.com/article');
    expect(result.markdown.length).toBeGreaterThanOrEqual(200);
    expect(result.markdown.length).toBeLessThan(500);
    expect(result.markdown).toContain('科学探究');
    expect(result.markdown).not.toMatch(/首页 导航|版权信息|隐私政策/);
  });

  it('normalizes Unicode and removes zero-width, BiDi and private-use controls', () => {
    expect(normalizeUntrustedText('Ａ\u200bB\u202eC\ue000D')).toBe('ABCD');
  });

  it.each([
    { url: 'https://example.com/100%_report.txt', expectedTitle: '100%_report.txt' },
    { url: 'https://example.com/%D6%D0%CE%C4.txt', expectedTitle: '%D6%D0%CE%C4.txt' },
  ])(
    'keeps the raw path segment as fallback title when percent-decoding fails: $url',
    async ({ url, expectedTitle }) => {
      const fetchImpl = vi.fn().mockResolvedValue(
        new Response('Plain text content for testing.', {
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        }),
      );
      const result = await fetchAndExtractUrl(url, { fetchImpl, dispatcher });
      expect(result.title).toBe(expectedTitle);
      expect(result.markdown).toBe('Plain text content for testing.');
    },
  );

  it('keeps the extracted HTML title even when the URL contains malformed percent-encoding', async () => {
    const html =
      '<html><head><title>Report Guide</title></head><body><p>Useful guide content.</p></body></html>';
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(html, { headers: { 'content-type': 'text/html' } }));
    const result = await fetchAndExtractUrl('https://example.com/100%_guide.html', {
      fetchImpl,
      dispatcher,
    });
    expect(result.title).toBe('Report Guide');
    expect(result.markdown).toBe('Useful guide content.');
  });

  it('fails fast without opening a connection when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = vi.fn();
    await expect(
      fetchAndExtractUrl('https://example.com/page', {
        fetchImpl,
        dispatcher,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ reason: 'network', message: 'Operation aborted' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('aborts the body read when the signal fires mid-download', async () => {
    const controller = new AbortController();
    let releasePull: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releasePull = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      async pull(stream) {
        stream.enqueue(new Uint8Array(1024));
        // Stall the stream until the test stops the run, so the next read is
        // in flight when the signal fires.
        await gate;
        stream.close();
      },
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(body, { headers: { 'content-type': 'text/plain' } }));
    const pending = fetchAndExtractUrl('https://example.com/slow', {
      fetchImpl,
      dispatcher,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    releasePull?.();
    await expect(pending).rejects.toMatchObject({
      reason: 'network',
      message: 'Operation aborted',
    });
  });
});

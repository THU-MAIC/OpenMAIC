/** The original bounded, pinned-DNS HTML/text/PDF reader. */
import { gfm } from '@joplin/turndown-plugin-gfm';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom/worker';
import TurndownService from 'turndown';
import {
  Agent,
  fetch as undiciFetch,
  type Dispatcher,
  type RequestInit as UndiciRequestInit,
} from 'undici';

import {
  getDocumentExtractorProvider,
  type DocumentExtractorConfig,
  type DocumentExtractorProvider,
} from '@/lib/document';
import {
  extractorConfigFor,
  resolveExtractionServices,
  type ExtractionServices,
} from '@/lib/server/material-extraction/services';
import { cutPdfPages } from '@/lib/document/local-parser/run';
import { normalizeUrlForStrictFetch } from '@/lib/server/ssrf-guard';
import { createPinnedAgent } from '@/lib/server/pinned-dispatcher';

const ALLOWED_CONTENT_TYPES = new Set([
  'text/html',
  'text/plain',
  'application/pdf',
  'application/xhtml+xml',
]);
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MIN_CHARS = 200;
const MAX_REDIRECTS = 5;
const CONNECT_TIMEOUT_MS = 5_000;
const HEADERS_TIMEOUT_MS = 10_000;
const BODY_TIMEOUT_MS = 30_000;
const MAX_PDF_PAGES = 50;
const MAX_PDF_EXTRACTED_CHARS = 1_000_000;
/**
 * Block markers count only while the extracted body is shorter than this, in
 * non-whitespace characters. A challenge page has little text: the public ones
 * measured extract to under 300, and Google's has about 740 in the whole page.
 * An article that merely mentions a marker is longer: the READMEs of
 * dessant/buster and mCaptcha/mCaptcha both have well over 1,000.
 */
const BLOCKED_PAGE_MAX_CHARS = 1_000;
const DEFAULT_BLOCKED_MARKERS = [
  '你似乎来到了没有知识存在的荒原',
  '环境异常',
  '完成验证',
  '访问过于频繁',
  '请完成安全验证',
  'captcha',
];

export type FetchUrlFailure = 'blocked' | 'empty' | 'unsupported_content_type' | 'network';

export class FetchUrlError extends Error {
  constructor(
    readonly reason: FetchUrlFailure,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'FetchUrlError';
  }
}

export interface ExtractedWebPage {
  sourceUrl: string;
  finalUrl: string;
  title: string;
  markdown: string;
  fetchedAt: string;
  contentType: string;
  truncated: boolean;
  downloadedBytes: number;
}

type FetchImplementation = (input: string | URL, init?: UndiciRequestInit) => Promise<Response>;

export interface FetchUrlOptions {
  /** The document service a fetched PDF may use; the deployment's by default. */
  extractionServices?: ExtractionServices;
  /**
   * Resolves the document service only once a fetched page turns out to be a
   * PDF, so an HTML or text read never depends on the document configuration.
   */
  loadExtractionServices?: () => Promise<ExtractionServices>;
  fetchImpl?: FetchImplementation;
  dispatcher?: Dispatcher;
  maxBytes?: number;
  minChars?: number;
  blockedMarkers?: string[];
  now?: () => Date;
  /** Test seam for the absolute body-read deadline. */
  bodyTimeoutMs?: number;
  /**
   * Optional session trust-gate callback. The tool supplies this so every
   * redirect target is authorized before a connection to that target starts.
   */
  isUrlAllowed?: (url: string) => Promise<boolean>;
  /**
   * Per-run cancellation. Passed to the undici request and raced against the
   * body read, so a session abort stops a large download within a read chunk
   * instead of waiting out the body timeout.
   */
  signal?: AbortSignal;
}

export { assertSafeLookupAddresses } from '@/lib/server/pinned-dispatcher';

/** Pin connection-time DNS to the exact answer set that passed IP classification. */
export function createPinnedFetchAgent(): Agent {
  return createPinnedAgent({
    headersTimeout: HEADERS_TIMEOUT_MS,
    bodyTimeout: BODY_TIMEOUT_MS,
    connectTimeout: CONNECT_TIMEOUT_MS,
  });
}

function mediaType(response: Response): string {
  return (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
}

/**
 * A signal-race promise that rejects with our own clear error when the
 * per-run signal aborts, with a cleanup to drop the listener once the race
 * settles. Used alongside undici's native signal handling: undici errors a
 * real body stream on abort, but a test double's Response is not tied to the
 * signal, so the race keeps the interruption observable on every transport.
 */
function abortReadRace(signal: AbortSignal): { promise: Promise<never>; cleanup: () => void } {
  if (signal.aborted) {
    return {
      promise: Promise.reject(new FetchUrlError('network', 'Operation aborted')),
      cleanup: () => {},
    };
  }
  let listener: (() => void) | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    listener = () => reject(new FetchUrlError('network', 'Operation aborted'));
    signal.addEventListener('abort', listener, { once: true });
  });
  return {
    promise,
    cleanup: () => {
      if (listener) signal.removeEventListener('abort', listener);
    },
  };
}

export async function readWithTruncation(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
  timeoutMs = BODY_TIMEOUT_MS,
): Promise<{ bytes: Buffer; truncated: boolean }> {
  if (!response.body) throw new FetchUrlError('network', 'Fetch response has no body');
  const declared = Number(response.headers.get('content-length'));
  let truncated = Number.isFinite(declared) && declared > maxBytes;
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  // This is an absolute body deadline, not an idle timeout that a malicious
  // peer can extend forever by dripping one byte before every reset.
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      const remainingTime = deadline - Date.now();
      if (remainingTime <= 0) {
        throw new FetchUrlError('network', 'Timed out while reading response body');
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new FetchUrlError('network', 'Timed out while reading response body')),
          remainingTime,
        );
        timer.unref?.();
      });
      const abort = signal ? abortReadRace(signal) : null;
      const { done, value } = await Promise.race([
        reader.read(),
        timeout,
        ...(abort ? [abort.promise] : []),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
        abort?.cleanup();
      });
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) chunks.push(Buffer.from(value.subarray(0, remaining)));
        total += Math.max(0, remaining);
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(Buffer.from(value));
      total += value.byteLength;
      if (total === maxBytes) {
        // A declared larger body is definitely truncated; an undeclared body
        // gets one more read so an exactly-max-sized response stays complete.
        if (truncated) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return { bytes: Buffer.concat(chunks, total), truncated };
}

export function normalizeUntrustedText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\u200B-\u200F\u2060\uFEFF]/gu, '')
    .replace(/[\u061C\u202A-\u202E\u2066-\u2069]/gu, '')
    .replace(/[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/gu, '')
    .replace(/\r\n?/g, '\n');
}

export function cleanMarkdown(value: string): string {
  return normalizeUntrustedText(value)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

export function extractHtmlToMarkdown(
  html: string,
  url: string,
): { title: string; markdown: string } {
  const { document } = parseHTML(html);
  // Readability resolves relative links and applies its scoring against this URL.
  Object.defineProperty(document, 'documentURI', { configurable: true, value: url });
  const article = new Readability(document as unknown as Document, { charThreshold: 200 }).parse();
  if (!article?.content) return { title: '', markdown: '' };
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  turndown.use(gfm);
  return {
    title: normalizeUntrustedText(article.title ?? '').trim(),
    markdown: cleanMarkdown(turndown.turndown(article.content)),
  };
}

/** PDF extraction uses the document slot first, then the local unpdf extractor. */
function pdfExtractionCandidates(services: ExtractionServices): Array<{
  provider: DocumentExtractorProvider;
  config: DocumentExtractorConfig;
}> {
  // The document slot's service first, then the local unpdf.
  const ids = [...(services.document ? [services.document.providerId] : []), 'unpdf'];
  return ids
    .map((id) => {
      const provider = getDocumentExtractorProvider(id);
      if (!provider) return null;
      return {
        provider,
        config: {
          ...extractorConfigFor(id, services),
          // fetch_url persists and returns text only. Avoid materializing
          // attacker-controlled PDF rasters in the application process.
          textOnly: true,
        },
      };
    })
    .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null)
    .filter((candidate) => candidate.provider.supportedMimeTypes.includes('application/pdf'));
}

async function extractPdfToMarkdown(
  bytes: Buffer,
  services: ExtractionServices,
  signal?: AbortSignal,
): Promise<{ title: string; markdown: string; truncated: boolean }> {
  const failures: string[] = [];
  for (const { provider, config } of pdfExtractionCandidates(services)) {
    try {
      const artifact = await provider.extract({
        buffer: bytes,
        fileName: 'fetched.pdf',
        fileSize: bytes.byteLength,
        mimeType: 'application/pdf',
        config: { ...config, ...(signal ? { signal } : {}) },
      });
      const chunks: string[] = [];
      let chars = 0;
      let truncated = false;
      for (const block of artifact.blocks) {
        if (block.type !== 'text' && block.type !== 'markdown') continue;
        const text = block.text?.trim();
        if (!text) continue;
        const separator = chunks.length > 0 ? '\n\n' : '';
        const remaining = MAX_PDF_EXTRACTED_CHARS - chars - separator.length;
        if (remaining <= 0) {
          truncated = true;
          break;
        }
        chunks.push(`${separator}${text.slice(0, remaining)}`);
        chars += separator.length + Math.min(text.length, remaining);
        if (text.length > remaining) {
          truncated = true;
          break;
        }
      }
      return {
        title: artifact.metadata.fileName ?? '',
        markdown: cleanMarkdown(chunks.join('')),
        truncated,
      };
    } catch (error) {
      signal?.throwIfAborted();
      failures.push(`${provider.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(
    failures.length > 0
      ? `PDF extraction failed: ${failures.join('; ')}`
      : 'No configured PDF extractor is available',
  );
}

/** Bound page fan-out before any configured PDF extractor sees the document. */
async function truncatePdfPages(
  bytes: Buffer,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; truncated: boolean }> {
  const cut = await cutPdfPages(bytes, MAX_PDF_PAGES, signal);
  return cut ? { bytes: cut, truncated: true } : { bytes, truncated: false };
}

export function contentThreshold(): number {
  const configured = Number(process.env.FETCH_URL_MIN_CONTENT_CHARS);
  return Number.isFinite(configured) && configured >= 1 ? configured : DEFAULT_MIN_CHARS;
}

export function antiBotMarkers(): string[] {
  const extra = (process.env.FETCH_URL_BLOCKED_MARKERS ?? '')
    .split(/[\n,]/u)
    .map((marker) => marker.trim())
    .filter(Boolean);
  return [...DEFAULT_BLOCKED_MARKERS, ...extra];
}

function matchingBlockedMarker(content: string, markers: string[]): string | undefined {
  const compact = normalizeUntrustedText(content).replace(/\s+/gu, '').toLowerCase();
  return markers.find((marker) => compact.includes(marker.toLowerCase()));
}

/** `markerText` may add text around the body; only the body's length is measured. */
function assertNotBlocked(body: string, markers: string[], markerText = body): void {
  if (body.replace(/\s+/gu, '').length >= BLOCKED_PAGE_MAX_CHARS) return;
  const blocked = matchingBlockedMarker(markerText, markers);
  if (blocked) {
    throw new FetchUrlError('blocked', `Page was blocked by anti-bot verification (${blocked})`);
  }
}

export function assertContentSuccess(
  markdown: string,
  markers: string[],
  minChars: number,
  markerText = markdown,
): void {
  assertNotBlocked(markdown, markers, markerText);
  const compact = markdown.replace(/\s+/gu, '');
  if (compact.length === 0) throw new FetchUrlError('empty', 'Extracted page body is empty');
  if (compact.length < minChars) {
    throw new FetchUrlError(
      'empty',
      `Extracted page body is too short (${compact.length} characters; minimum ${minChars})`,
    );
  }
}

/** Download, redirect-check and losslessly extract a repeat-readable page. */
export async function fetchAndExtractUrl(
  input: string,
  options: FetchUrlOptions = {},
): Promise<ExtractedWebPage> {
  const source = normalizeUrlForStrictFetch(input);
  const ownedAgent = options.dispatcher ? null : createPinnedFetchAgent();
  const dispatcher = options.dispatcher ?? ownedAgent!;
  const fetchImpl = options.fetchImpl ?? (undiciFetch as unknown as FetchImplementation);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? BODY_TIMEOUT_MS;
  let current = source;
  let headers: Record<string, string> = { accept: [...ALLOWED_CONTENT_TYPES].join(', ') };
  try {
    // Fail fast on an already-aborted run: no point opening a connection the
    // caller has already given up on.
    if (options.signal?.aborted) {
      throw new FetchUrlError('network', 'Operation aborted', { cause: options.signal.reason });
    }
    for (let redirects = 0; ; redirects += 1) {
      const response = await fetchImpl(current, {
        method: 'GET',
        redirect: 'manual',
        headers,
        dispatcher,
        headersTimeout: HEADERS_TIMEOUT_MS,
        bodyTimeout: bodyTimeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
      } as UndiciRequestInit & { headersTimeout: number; bodyTimeout: number });
      if (response.status >= 300 && response.status < 400) {
        if (redirects >= MAX_REDIRECTS) {
          throw new FetchUrlError('network', `Too many redirects (maximum ${MAX_REDIRECTS})`);
        }
        const location = response.headers.get('location');
        if (!location) throw new FetchUrlError('network', 'Redirect response has no Location');
        const next = normalizeUrlForStrictFetch(new URL(location, current).href);
        await response.body?.cancel().catch(() => undefined);
        if (options.isUrlAllowed && !(await options.isUrlAllowed(next.href))) {
          throw new FetchUrlError(
            'blocked',
            'Redirect target is not allowed by the session URL trust gate',
          );
        }
        if (next.origin !== current.origin) {
          const { authorization: _authorization, cookie: _cookie, ...safeHeaders } = headers;
          headers = safeHeaders;
        }
        current = next;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new FetchUrlError('network', `Remote server returned HTTP ${response.status}`);
      }
      const contentType = mediaType(response);
      if (!ALLOWED_CONTENT_TYPES.has(contentType)) {
        await response.body?.cancel().catch(() => undefined);
        throw new FetchUrlError(
          'unsupported_content_type',
          `Unsupported content type: ${contentType || '(missing)'}`,
        );
      }
      const downloaded = await readWithTruncation(
        response,
        maxBytes,
        options.signal,
        bodyTimeoutMs,
      );
      const markers = options.blockedMarkers ?? antiBotMarkers();
      const rawText = contentType === 'application/pdf' ? '' : downloaded.bytes.toString('utf8');
      // Before extraction, which throws on a response that contains no HTML element.
      assertNotBlocked(rawText, markers);
      let extracted: { title: string; markdown: string; truncated?: boolean };
      if (contentType === 'text/html' || contentType === 'application/xhtml+xml') {
        extracted = extractHtmlToMarkdown(downloaded.bytes.toString('utf8'), current.href);
      } else if (contentType === 'application/pdf') {
        const prepared = await truncatePdfPages(downloaded.bytes, options.signal);
        extracted = await extractPdfToMarkdown(
          prepared.bytes,
          options.extractionServices ??
            (await (options.loadExtractionServices ?? resolveExtractionServices)()),
          options.signal,
        );
        downloaded.truncated ||= prepared.truncated || extracted.truncated === true;
      } else {
        extracted = { title: '', markdown: cleanMarkdown(downloaded.bytes.toString('utf8')) };
      }
      // A challenge page may name its marker only in markup that extraction drops.
      assertContentSuccess(
        extracted.markdown,
        markers,
        options.minChars ?? contentThreshold(),
        `${rawText}\n${extracted.markdown}`,
      );
      const fallbackTitle = decodeURIComponent(
        current.pathname.split('/').filter(Boolean).at(-1) ?? current.hostname,
      );
      return {
        sourceUrl: source.href,
        finalUrl: current.href,
        title: extracted.title || fallbackTitle,
        markdown: extracted.markdown,
        fetchedAt: (options.now ?? (() => new Date()))().toISOString(),
        contentType,
        truncated: downloaded.truncated,
        downloadedBytes: downloaded.bytes.byteLength,
      };
    }
  } catch (error) {
    if (error instanceof FetchUrlError) throw error;
    throw new FetchUrlError('network', error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  } finally {
    await ownedAgent?.close().catch(() => undefined);
  }
}

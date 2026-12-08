import { proxyFetch } from '@/lib/server/proxy-fetch';
import type { WebSearchResult, WebSearchSource } from '@/lib/types/web-search';
import { normalizeWebSearchQuery } from './utils';

const RESPONSE_LIMIT = 2 * 1024 * 1024;
const EXCERPT_LIMIT = 1500;

function endpoint(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error();
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = path.endsWith('/web/search') ? path : `${path || '/v1'}/web/search`;
    return url.toString();
  } catch {
    throw new Error('Unsupported Context.dev base URL');
  }
}

function safeSourceUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > 4096 || /[\u0000-\u0020\u007f\\]/.test(text)) return undefined;
  try {
    const url = new URL(text);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function mapSource(value: unknown, index: number): WebSearchSource | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const result = value as Record<string, unknown>;
  const url = safeSourceUrl(result.url);
  if (!url) return undefined;
  const highlights = result.highlights as { code?: unknown; highlights?: unknown } | null;
  const passages =
    highlights?.code === 'SUCCESS' && Array.isArray(highlights.highlights)
      ? highlights.highlights.filter(
          (passage): passage is string => typeof passage === 'string' && !!passage.trim(),
        )
      : [];
  const description = typeof result.description === 'string' ? result.description.trim() : '';
  return {
    title: typeof result.title === 'string' && result.title.trim() ? result.title.trim() : url,
    url,
    content: (passages.length
      ? passages.map((passage) => passage.trim()).join('\n\n')
      : description
        ? `Description: ${description}`
        : ''
    ).slice(0, EXCERPT_LIMIT),
    score: Number((1 - index * 0.05).toFixed(2)),
  };
}

async function readResponse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > RESPONSE_LIMIT) {
        await reader.cancel();
        throw new Error();
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

export async function searchWithContextDev(params: {
  query: string;
  apiKey: string;
  maxResults?: number;
  baseUrl?: string;
  signal?: AbortSignal;
}): Promise<WebSearchResult> {
  const { apiKey, maxResults = 5, baseUrl = 'https://api.context.dev/v1', signal } = params;
  if (!apiKey.trim()) throw new Error('Context.dev API key is not configured');
  const query = normalizeWebSearchQuery(params.query);
  if (!query) throw new Error('Context.dev search query is required');
  const limit = Number.isFinite(maxResults)
    ? Math.max(1, Math.min(Math.floor(maxResults), 100))
    : 5;
  const url = endpoint(baseUrl);
  const startedAt = Date.now();
  const timeout = AbortSignal.timeout(30_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const safeRequestError = () => {
    if (signal?.aborted) return new DOMException('Context.dev search aborted', 'AbortError');
    if (timeout.aborted) return new Error('Context.dev search timed out');
    return new Error('Context.dev search request failed');
  };
  let response: Response;
  try {
    response = await proxyFetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        query,
        numResults: limit,
        highlightsOptions: { enabled: true, maxCharacters: EXCERPT_LIMIT },
      }),
      signal: requestSignal,
    });
  } catch {
    throw safeRequestError();
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Context.dev API error (HTTP ${response.status})`);
  }
  let data: unknown;
  try {
    data = await readResponse(response);
  } catch {
    if (requestSignal.aborted) throw safeRequestError();
    throw new Error('Invalid Context.dev search response');
  }
  if (!data || typeof data !== 'object' || !Array.isArray((data as { results?: unknown }).results))
    throw new Error('Invalid Context.dev search response');
  const sources = (data as { results: unknown[] }).results
    .slice(0, 100)
    .map(mapSource)
    .filter((source): source is WebSearchSource => !!source)
    .slice(0, limit);
  return { answer: '', sources, query, responseTime: (Date.now() - startedAt) / 1000 };
}

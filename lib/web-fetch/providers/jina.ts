import { withAbort } from '../abort';
import type { WebFetchProvider } from '../types';
import {
  JINA_READER_DEFAULT_BASE_URL,
  isOfficialJinaBaseUrl,
  jinaEndpoint,
} from '@/lib/web-search/jina-endpoint';

/** Endpoint identity comes from the configured API base; a custom gateway keeps its path. */
export function jinaReaderEndpoint(baseUrl: string): string {
  return jinaEndpoint(baseUrl, 'reader');
}

/**
 * Jina Reader (`POST https://r.jina.ai/`): returns the page's content as Markdown.
 * Shares the `jina` provider (one API key) with Jina AI web search.
 * Docs: https://jina.ai/reader
 */
export const jina: Extract<WebFetchProvider, { hosted: true }> = {
  id: 'jina',
  name: 'Jina AI',
  icon: '/logos/jina.svg',
  hosted: true,
  requiresApiKey: true,
  defaultBaseUrl: JINA_READER_DEFAULT_BASE_URL,
  acceptsWorkspaceBaseUrl: isOfficialJinaBaseUrl,
  resolveCredentials: (credentials = {}) => ({
    ...credentials,
    baseUrl: credentials.baseUrl ?? JINA_READER_DEFAULT_BASE_URL,
  }),
  extract: async (url, options) => {
    const credentials = jina.resolveCredentials(options.credentials);
    const apiKey = credentials.apiKey?.trim();
    if (!apiKey) throw new Error('Web fetch provider requires an API key');
    if (/[\r\n]/.test(apiKey)) throw new Error('Invalid web fetch API key');
    const bodyTimeoutMs = options.bodyTimeoutMs ?? 30_000;
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(bodyTimeoutMs)])
      : AbortSignal.timeout(bodyTimeoutMs);
    signal.throwIfAborted();
    const { Agent } = await import('undici');
    const { proxyFetch } = await import('@/lib/server/proxy-fetch');
    const agent = new Agent({
      connect: { timeout: 5_000 },
      // Jina Reader renders the page before answering, so headers arrive with the body.
      headersTimeout: bodyTimeoutMs,
      bodyTimeout: bodyTimeoutMs,
    });
    try {
      const endpoint = jinaReaderEndpoint(credentials.baseUrl!);
      const timeoutSeconds = Math.max(1, Math.ceil(bodyTimeoutMs / 1000));
      // No transport retry: a reader fetch is a billed request that may already have run.
      const response = await withAbort(
        proxyFetch(
          endpoint,
          {
            method: 'POST',
            redirect: 'error',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              Accept: 'application/json',
              'Content-Type': 'application/json',
              // Stop reading server-side at the same deadline the caller enforces.
              'X-Timeout': String(timeoutSeconds),
            },
            body: JSON.stringify({ url }),
            signal,
            dispatcher: agent,
          } as RequestInit & { dispatcher: typeof agent },
          {
            proxy: credentials.proxy,
            timeouts: {
              connectTimeout: 5_000,
              headersTimeout: bodyTimeoutMs,
              bodyTimeout: bodyTimeoutMs,
            },
          },
        ),
        signal,
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        // Do not relay vendor messages, which can echo credentials or request data.
        throw new Error(`Web fetch provider returned HTTP ${response.status}`);
      }
      const { readWithTruncation } = await import('../builtin-extraction');
      const body = await readWithTruncation(
        response,
        4 * (options.maxBytes ?? 5 * 1024 * 1024) + 65_536,
        signal,
        bodyTimeoutMs,
      );
      if (body.truncated) throw new Error('Web fetch response exceeds the transport byte limit');
      let result: unknown;
      try {
        result = JSON.parse(body.bytes.toString('utf8'));
      } catch {
        throw new Error('Invalid web fetch JSON response');
      }
      signal.throwIfAborted();
      if (!result || typeof result !== 'object' || Array.isArray(result))
        throw new Error('Invalid web fetch response');
      const { code, data } = result as { code?: unknown; data?: unknown };
      if (code !== undefined && code !== 200) throw new Error('Invalid web fetch response');
      if (!data || typeof data !== 'object' || Array.isArray(data))
        throw new Error('Invalid web fetch response');
      const record = data as Record<string, unknown>;
      // Jina Reader answers HTTP 200 for a page that failed upstream; report it like the builtin reader.
      if (typeof record.httpStatus === 'number' && record.httpStatus >= 400) {
        throw new Error(`Remote server returned HTTP ${record.httpStatus}`);
      }
      const markdown = record.content;
      if (typeof markdown !== 'string') {
        throw new Error('Web fetch response has no Markdown content');
      }
      const title =
        typeof record.title === 'string' && record.title.trim() ? record.title.trim() : undefined;
      const finalUrl =
        typeof record.finalUrl === 'string' && record.finalUrl.trim()
          ? record.finalUrl.trim()
          : typeof record.url === 'string' && record.url.trim()
            ? record.url.trim()
            : undefined;
      return {
        markdown,
        ...(title ? { title } : {}),
        ...(finalUrl ? { finalUrl } : {}),
      };
    } finally {
      await agent.destroy();
    }
  },
};

export default jina;

/** Jina AI's cloud Search and Reader roots, shared by the `jina` preset. */
export const JINA_SEARCH_DEFAULT_BASE_URL = 'https://s.jina.ai';
export const JINA_READER_DEFAULT_BASE_URL = 'https://r.jina.ai';

/** Official cloud API roots a workspace may save (either reaches both tools). */
export const JINA_OFFICIAL_BASE_URLS = [
  JINA_SEARCH_DEFAULT_BASE_URL,
  JINA_READER_DEFAULT_BASE_URL,
] as const;

export function isOfficialJinaBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl.trim());
    if (
      parsed.protocol !== 'https:' ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.pathname.replace(/\/+$/, '') !== ''
    ) {
      return false;
    }
    return (JINA_OFFICIAL_BASE_URLS as readonly string[]).includes(parsed.origin);
  } catch {
    return false;
  }
}

/**
 * One `jina` provider serves web search (`s.jina.ai`) and web fetch (`r.jina.ai`)
 * with the same API key. When an official Jina host is configured on the shared
 * provider, map `r.jina.ai` <-> `s.jina.ai` to reach the requested tool; a
 * deployment-configured custom gateway preserves its own host and path prefix.
 */
export function jinaEndpoint(baseUrl: string, tool: 'search' | 'reader'): string {
  const base = new URL(baseUrl.trim());
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.search ||
    base.hash ||
    base.username ||
    base.password
  ) {
    throw new Error('Invalid Jina AI API base URL');
  }
  const normalizedPath = base.pathname.replace(/\/+$/, '');
  if (
    base.protocol === 'https:' &&
    !base.port &&
    normalizedPath === '' &&
    (base.hostname === 's.jina.ai' || base.hostname === 'r.jina.ai')
  ) {
    base.hostname = tool === 'search' ? 's.jina.ai' : 'r.jina.ai';
    base.pathname = '/';
    return base.href;
  }
  base.pathname = normalizedPath || '/';
  return base.href;
}

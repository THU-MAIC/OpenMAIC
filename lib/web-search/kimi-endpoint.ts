/**
 * Kimi search endpoint from the account's API base. Callers pass that base
 * only: Coding Plan (`/coding/v1`) uses `/search`; the Open Platform uses
 * `/tools/search_pro`.
 */
export function kimiSearchEndpoint(baseUrl: string): { url: string; coding: boolean } {
  const base = baseUrl.replace(/\/+$/, '');
  const coding = new URL(base).pathname.replace(/\/+$/, '').endsWith('/coding/v1');
  return { url: `${base}${coding ? '/search' : '/tools/search_pro'}`, coding };
}

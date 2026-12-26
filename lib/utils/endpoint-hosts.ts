/**
 * Whether a set of endpoints lives on more than one hostname.
 *
 * Token plans such as Volcengine Ark route chat, search and speech to
 * different hosts; a single `provider.baseUrl` cannot cover them. Plans whose
 * capabilities share one host (MiniMax, TokenDance) still take a global
 * override. Client code imports this module instead of `provider-presets`.
 */
export function hasMultipleEndpointHosts(urls: Iterable<string | undefined>): boolean {
  const hosts = new Set<string>();
  for (const url of urls) {
    if (!url) continue;
    try {
      hosts.add(new URL(url).hostname);
    } catch {
      // A value the URL parser refuses is not a host we can compare.
    }
  }
  return hosts.size > 1;
}

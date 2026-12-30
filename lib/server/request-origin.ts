/** Where a request comes from and which host it names, for the proxy and the routes. */
import { isTrustedProxyIdentity } from '@/lib/server/client-identity';

/** The site address the operator configured, when there is one. */
function configuredSite(): URL | undefined {
  const origin = process.env.OPENMAIC_APP_ORIGIN?.trim();
  return origin && URL.canParse(origin) ? new URL(origin) : undefined;
}

function firstValue(value: string): string {
  return value.split(',', 1)[0]!.trim().toLowerCase();
}

/** Prefer Fetch Metadata, then compare the Origin host when supplied. */
export function isFromThisSite(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site !== null) return site.trim().toLowerCase() === 'same-origin';
  const origin = request.headers.get('origin');
  if (origin === null) return true;
  if (!URL.canParse(origin)) return false;
  const originHost = new URL(origin).host;
  const hosts = [
    request.headers.get('host'),
    request.headers.get('x-forwarded-host'),
    URL.canParse(request.url) ? new URL(request.url).host : null,
    configuredSite()?.host,
  ];
  return hosts.some((host) => !!host && firstValue(host) === originHost);
}

/** Local network suffixes accepted by personal installations. */
const LOCAL_NAME = /\.(?:local|localhost|internal|lan|home\.arpa)$/;

/** Match local names or the configured site, respecting the proxy setting. */
export function isKnownHost(headers: Headers): boolean {
  const named =
    (isTrustedProxyIdentity() && headers.get('x-forwarded-host')) || headers.get('host');
  if (!named) return true;
  const url = `http://${firstValue(named)}`;
  if (!URL.canParse(url)) return false;
  // The URL parser reads a name that ends in a number as an IPv4 address, or refuses it.
  const { hostname } = new URL(url);
  return (
    !hostname.includes('.') ||
    /^[\d.]+$/.test(hostname) ||
    LOCAL_NAME.test(hostname) ||
    hostname === configuredSite()?.hostname
  );
}

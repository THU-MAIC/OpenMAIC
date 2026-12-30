import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

export class UnsafeNetworkTargetError extends Error {
  override name = 'UnsafeNetworkTargetError';
}

export interface SsrfValidationPolicy {
  allowLocalNetworks: boolean;
  clientSupplied?: boolean;
}

export function allowLocalNetworksEnabled(): boolean {
  const flag = process.env.ALLOW_LOCAL_NETWORKS;
  return flag === '1' || flag === 'true';
}

export function findUnsafeNetworkTargetError(error: unknown): UnsafeNetworkTargetError | null {
  const seen = new Set<unknown>();
  const stack = [error];
  while (stack.length) {
    const current = stack.pop();
    if (current instanceof UnsafeNetworkTargetError) return current;
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    if ('cause' in current) stack.push(current.cause);
    if (current instanceof AggregateError) {
      for (let i = current.errors.length - 1; i >= 0; i--) stack.push(current.errors[i]);
    }
  }
  return null;
}

const metadata = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '169.254.170.23',
  'fd00:ec2::254',
  'fd00:ec2::23',
  '100.100.100.200',
  '168.63.129.16',
  '192.0.0.192',
]);
const metadataMessage = 'Cloud instance metadata endpoints are never allowed';
const localMessage = 'Local/private network URLs are not allowed';
const invalidAddress = 'Invalid network address';
const privateRanges = new Set([
  'private',
  'uniqueLocal',
  'deprecatedSiteLocal',
  'loopback',
  'unspecified',
  'linkLocal',
]);
const benchmark = ipaddr.IPv4.parseCIDR('198.18.0.0/15');
type Address = ipaddr.IPv4 | ipaddr.IPv6;

function normalize(input: string) {
  const host = input.trim().toLowerCase();
  const bracketed = host.startsWith('[') && host.endsWith(']');
  let end = bracketed ? host.length - 1 : host.length;
  // Scan the suffix once so long interior runs of dots cannot trigger backtracking.
  while (end > 0 && host[end - 1] === '.') end--;
  return host.slice(bracketed ? 1 : 0, end);
}

// A transition address can carry both a tunnel endpoint and an ISATAP interface ID.
function addresses(value: string): Address[] {
  const host = normalize(value);
  if (!isIP(host)) return [];
  // A zone identifies the interface, not a different IPv6 destination.
  const ip = ipaddr.process(host.split('%', 1)[0]);
  if (ip instanceof ipaddr.IPv4) return [ip];
  const result: Address[] = [ip];
  const h = ip.parts;
  const range = ip.range();
  if (range === '6to4') result.push(ipaddr.fromByteArray(ip.toByteArray().slice(2, 6)));
  const tail = ip.toByteArray().slice(-4);
  if (range === 'teredo') result.push(new ipaddr.IPv4(tail.map((byte) => byte ^ 255)));
  const isatap = (h[4] === 0 || h[4] === 0x200) && h[5] === 0x5efe;
  const compatible = h.slice(0, 6).every((word) => word === 0) && (h[6] !== 0 || h[7] > 1);
  if (isatap || compatible || range === 'rfc6052' || range === 'rfc6145') {
    result.push(new ipaddr.IPv4(tail));
  }
  return result;
}

function privateAddress(ip: Address) {
  return privateRanges.has(ip.range());
}

export function isPrivateIP(ip: string): boolean {
  return addresses(ip).some(privateAddress);
}

function isMetadata(ip: Address) {
  return metadata.has(ip.toString());
}

export function assertSafeIp(value: string): void {
  const ips = addresses(value);
  if (!ips.length) throw new UnsafeNetworkTargetError(invalidAddress);
  if (ips.some(isMetadata)) {
    throw new UnsafeNetworkTargetError('Private or reserved address. ' + metadataMessage);
  }
  if (ips.some((ip) => privateAddress(ip) || ip.range() !== 'unicast')) {
    throw new UnsafeNetworkTargetError(localMessage);
  }
}

function localRefusal(policy: SsrfValidationPolicy, fake = false) {
  const message = fake
    ? '198.18.0.0/15 usually means a TUN/fake-ip proxy answered DNS'
    : localMessage;
  return policy.clientSupplied
    ? message +
        ' for a client-supplied endpoint. ALLOW_LOCAL_NETWORKS does not apply to client-supplied endpoints.'
    : message + '. Set ALLOW_LOCAL_NETWORKS=true to permit local networks.';
}

function fakeIp(ip: Address) {
  return ip instanceof ipaddr.IPv4 && ip.match(benchmark);
}

// Apply each tier to the entire answer set before considering lower priorities.
function refusal(ips: Address[], policy: SsrfValidationPolicy): string | null {
  if (ips.some(isMetadata)) return metadataMessage;
  if (
    ips.some((ip) => !fakeIp(ip) && ['reserved', 'broadcast', 'multicast'].includes(ip.range()))
  ) {
    return localMessage;
  }
  if (policy.allowLocalNetworks) return null;
  if (ips.some(fakeIp)) return localRefusal(policy, true);
  if (ips.some((ip) => privateAddress(ip) || ip.range() === 'carrierGradeNat'))
    return localRefusal(policy);
  return null;
}

export function connectionAddressBlockReason(
  value: string,
  allowLocalNetworks: boolean,
): string | null {
  const ips = addresses(value);
  return ips.length ? refusal(ips, { allowLocalNetworks }) : invalidAddress;
}

export function assertSafeConnectionAddress(value: string, allowLocalNetworks: boolean): void {
  const reason = connectionAddressBlockReason(value, allowLocalNetworks);
  if (reason) throw new UnsafeNetworkTargetError(reason);
}

function parseHttp(value: string): URL | string {
  const url = URL.parse(value);
  if (!url) return 'Invalid URL';
  return url.protocol === 'http:' || url.protocol === 'https:'
    ? url
    : 'Only HTTP(S) URLs are allowed';
}

function hostRefusal(host: string, policy: SsrfValidationPolicy) {
  if (host === 'metadata.google.internal') return metadataMessage;
  if (!policy.allowLocalNetworks && (host === 'localhost' || host.endsWith('.local')))
    return localRefusal(policy);
  return null;
}

export function normalizeUrlForStrictFetch(value: string): URL {
  const url = parseHttp(value);
  if (typeof url === 'string') throw new UnsafeNetworkTargetError(url);
  if (url.username || url.password)
    throw new UnsafeNetworkTargetError('URLs containing userinfo are not allowed');
  if (url.port && !['80', '443'].includes(url.port))
    throw new UnsafeNetworkTargetError('Only ports 80 and 443 are allowed');
  const host = normalize(url.hostname);
  if (hostRefusal(host, { allowLocalNetworks: false }))
    throw new UnsafeNetworkTargetError('Private or reserved hostname');
  if (isIP(host)) assertSafeIp(host);
  return url;
}

async function lookup(host: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      dns.lookup(host, { all: true, verbatim: true }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 3000);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function validateUrlForSSRFWithPolicy(
  url: string,
  policy: SsrfValidationPolicy,
): Promise<string | null> {
  const parsed = parseHttp(url);
  if (typeof parsed === 'string') return parsed;
  const host = normalize(parsed.hostname);
  const reason = hostRefusal(host, policy);
  if (reason) return reason;
  if (isIP(host)) return refusal(addresses(host), policy);
  const answers = await lookup(host);
  if (!answers?.length)
    return policy.allowLocalNetworks ? null : 'Unable to verify hostname safety';
  const groups = answers.map((answer) => addresses(answer.address));
  return (
    refusal(groups.flat(), policy) ??
    (groups.some((group) => !group.length) ? invalidAddress : null)
  );
}

export function validateUrlForSSRF(url: string) {
  return validateUrlForSSRFWithPolicy(url, { allowLocalNetworks: allowLocalNetworksEnabled() });
}

export async function validateClientBaseUrl(url: string) {
  if (/[?#]/.test(url)) return 'Base URL must not contain a query string or fragment';
  return validateUrlForSSRF(url);
}

export function validatePublicUrlForSSRF(url: string) {
  return validateUrlForSSRFWithPolicy(url, { allowLocalNetworks: false, clientSupplied: true });
}

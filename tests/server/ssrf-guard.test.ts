import { afterEach, expect, it, vi } from 'vitest';
import {
  assertSafeIp,
  assertSafeConnectionAddress,
  connectionAddressBlockReason,
  findUnsafeNetworkTargetError,
  isPrivateIP,
  normalizeUrlForStrictFetch,
  UnsafeNetworkTargetError,
  validateClientBaseUrl,
  validatePublicUrlForSSRF,
  validateUrlForSSRF,
  validateUrlForSSRFWithPolicy,
} from '@/lib/server/ssrf-guard';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('node:dns', () => ({ promises: { lookup } }));
afterEach(() => {
  lookup.mockReset();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function check(host: string, allowLocalNetworks = false) {
  const authority = host.includes(':') ? '[' + host + ']' : host;
  return validateUrlForSSRFWithPolicy('https://' + authority, { allowLocalNetworks });
}

it.each([
  '8.8.4.4',
  '172.15.255.254',
  '172.32.0.1',
  '100.63.255.255',
  '2606:4700:4700::1111',
  '::ffff:8.8.4.4',
])('accepts public unicast %s', async (ip) => {
  expect(await check(ip)).toBeNull();
  expect(isPrivateIP(ip)).toBe(false);
  assertSafeIp(ip);
  assertSafeConnectionAddress(ip, false);
  expect(lookup).not.toHaveBeenCalled();
});

it.each([
  '10.44.1.2',
  '172.16.0.0',
  '172.31.255.255',
  '192.168.7.1',
  '127.255.0.1',
  '0.1.2.3',
  '0.0.0.0',
  '169.254.0.7',
  '::',
  '::1',
  'fc00::',
  'fdff::12',
  'fe80::1',
  'fec0::4',
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '2002:7f00:1::1',
  '2001::80ff:fffe',
  '2606::5efe:10.1.2.3',
  '64:ff9b:1::127.0.0.1',
  '::127.0.0.1',
])('requires opt-in for private %s', async (ip) => {
  expect(isPrivateIP(' [' + ip.toUpperCase() + '] ')).toBe(true);
  expect(await check(ip)).toMatch(/Local\/private/);
  expect(await check(ip, true)).toBeNull();
  expect(() => assertSafeIp(ip)).toThrow(UnsafeNetworkTargetError);
  expect(() => assertSafeConnectionAddress(ip, false)).toThrow(UnsafeNetworkTargetError);
  assertSafeConnectionAddress(ip, true);
});

it.each([
  '169.254.169.254',
  '169.254.170.2',
  '169.254.170.23',
  'fd00:ec2::254',
  'fd00:ec2::23',
  '100.100.100.200',
  '168.63.129.16',
  '192.0.0.192',
  '::ffff:169.254.169.254',
  '::ffff:a9fe:a9fe',
  '2002:a9fe:a9fe::',
  '2001:0:1234:5678:0:0:5601:5601',
  '2001:db8::200:5efe:a9fe:a9fe',
  '64:ff9b::a9fe:a9fe',
  '64:ff9b:1::a9fe:a9fe',
  '::ffff:0:169.254.169.254',
  '::a9fe:a9fe',
  '2002:7f00:1:0:0:5efe:a9fe:a9fe',
])('always blocks metadata at %s', async (ip) => {
  expect(await check(ip, true)).toMatch(/metadata/);
  expect(connectionAddressBlockReason(ip, true)).toMatch(/metadata/);
  expect(() => assertSafeIp(ip)).toThrow(/metadata/);
});

it.each(['100.64.0.0', '100.127.255.255', '64:ff9b::100.64.0.1'])(
  'distinguishes carrier NAT from private addresses at %s',
  async (ip) => {
    expect(isPrivateIP(ip)).toBe(false);
    expect(await check(ip)).toMatch(/Local/);
    expect(await check(ip, true)).toBeNull();
  },
);
it.each(['198.18.0.0', '198.19.255.255', '::ffff:198.18.1.2', '2002:c612:1::'])(
  'explains synthetic DNS for %s',
  async (ip) => {
    expect(await check(ip)).toMatch(/198.18.0.0\/15.*fake-ip/);
    expect(await check(ip, true)).toBeNull();
    expect(connectionAddressBlockReason(ip, false)).toContain('fake-ip');
  },
);
it.each([
  '240.1.2.3',
  '224.0.0.9',
  '255.255.255.255',
  '192.0.2.5',
  '198.51.100.7',
  '203.0.113.2',
  '192.0.0.1',
  'ff02::1',
  '2002:c000:201::',
])('cannot opt into %s', async (ip) => {
  expect(await check(ip, true)).toMatch(/Local/);
  expect(connectionAddressBlockReason(ip, true)).toBe(await check(ip));
  expect(await check(ip)).not.toContain('ALLOW_LOCAL_NETWORKS');
});

it('rejects invalid inputs without reflecting them', async () => {
  expect(await validateUrlForSSRF('invalid')).toBe('Invalid URL');
  for (const scheme of ['ftp', 'file', 'gopher'])
    expect(await validateUrlForSSRF(scheme + '://example.org')).toBe(
      'Only HTTP(S) URLs are allowed',
    );
  for (const input of ['secret.example', '1::2::3', '::zz', '1:2:3:4:5:6:7']) {
    expect(connectionAddressBlockReason(input, true)).not.toContain(input);
    expect(() => assertSafeIp(input)).toThrow(UnsafeNetworkTargetError);
  }
});
it('normalizes host forms before consulting DNS', async () => {
  for (const name of [
    '2130706433',
    '0177.0.0.1',
    '0x7f000001',
    '127.1',
    'LOCALHOST.',
    'db.LOCAL..',
  ])
    expect(await check(name)).toContain('Local');
  expect(await check('METADATA.GOOGLE.INTERNAL..', true)).toContain('metadata');
  for (const end of ['?', '#', '#fragment', '?q=1'])
    expect(await validateClientBaseUrl('https://api.example/' + end)).toContain(
      'query string or fragment',
    );
  expect(lookup).not.toHaveBeenCalled();
});

it('normalizes long dot runs in linear time and strips only trailing dots', async () => {
  const dots = '.'.repeat(80_000);
  const host = 'cdn' + dots + 'example';
  lookup.mockResolvedValueOnce([{ address: '8.8.4.4', family: 4 }]);

  const start = performance.now();
  const result = await check(host + dots);
  const elapsed = performance.now() - start;

  expect(result).toBeNull();
  expect(lookup).toHaveBeenCalledWith(host, { all: true, verbatim: true });
  // Leave ample headroom for CI while catching multi-second quadratic scans.
  expect(elapsed).toBeLessThan(1000);
});

it('ranks the entire DNS result before returning a reason', async () => {
  const ips = ['8.8.4.4', '10.1.2.3', '198.18.1.1', '192.0.2.1', '169.254.170.2'];
  for (const reason of ['metadata', 'Local', 'fake-ip', 'Local', null]) {
    lookup.mockResolvedValue(ips.map((address) => ({ address, family: 4 })));
    const problem = await check('CDN.example..');
    if (reason) expect(problem).toContain(reason);
    else expect(problem).toBeNull();
    if (ips.length >= 4) expect(await check('cdn.example', true)).toContain(reason);
    ips.pop();
  }
  expect(lookup).toHaveBeenCalledWith('cdn.example', { all: true, verbatim: true });
});

it.each([true, false])('bounds DNS failure with local access %s', async (allow) => {
  vi.useFakeTimers();
  const expected = allow ? null : 'Unable to verify hostname safety';
  lookup
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce([])
    .mockReturnValueOnce(new Promise(() => {}));
  expect(await check('unknown.test', allow)).toBe(expected);
  expect(await check('unknown.test', allow)).toBe(expected);
  expect(vi.getTimerCount()).toBe(0);
  const pending = check('unknown.test', allow);
  await vi.advanceTimersByTimeAsync(3000);
  expect(await pending).toBe(expected);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps client endpoints strict when local access is enabled', async () => {
  for (const flag of ['true', '1']) {
    vi.stubEnv('ALLOW_LOCAL_NETWORKS', flag);
    for (const ip of ['127.0.0.1', '198.19.0.1']) {
      expect(await validateClientBaseUrl('http://' + ip)).toBeNull();
      expect(await validatePublicUrlForSSRF('http://' + ip)).toMatch(
        /ALLOW_LOCAL_NETWORKS does not apply/,
      );
    }
  }
});
it('validates strict URLs synchronously', () => {
  for (const url of [
    'bad',
    'ftp://example.com',
    'http://a:b@example.org',
    'http://example.org:8181',
    'http://printer.local',
    'http://[2002:808:808::]',
  ])
    expect(() => normalizeUrlForStrictFetch(url)).toThrow(UnsafeNetworkTargetError);
  expect(normalizeUrlForStrictFetch('https://cdn.test:443').hostname).toBe('cdn.test');
  expect(lookup).not.toHaveBeenCalled();
});
it('finds the first unsafe cause across cycles and nested aggregates', () => {
  const cycle = new Error();
  cycle.cause = cycle;
  const first = new UnsafeNetworkTargetError('first');
  const wrapper = new TypeError('fetch failed', {
    cause: new AggregateError([cycle, { cause: first }, new UnsafeNetworkTargetError('second')]),
  });
  expect(findUnsafeNetworkTargetError(wrapper)).toBe(first);
  expect(findUnsafeNetworkTargetError(cycle)).toBeNull();
});

it('classifies scoped IPv6 destinations independently of interface names', () => {
  expect(connectionAddressBlockReason('fd00:ec2::254%en0', true)).toContain('metadata');
  expect(connectionAddressBlockReason('fe80::1%en-1', false)).toContain('Local');
});

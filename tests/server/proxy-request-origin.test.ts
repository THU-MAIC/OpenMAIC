import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import { proxy } from '@/proxy';

const SITE = 'https://openmaic.example.com';

beforeEach(() => {
  for (const name of [
    'ACCESS_CODE',
    'OPENMAIC_APP_ORIGIN',
    'OWNER_SINGLE_USER',
    'OWNER_SINGLE_USER_ID',
    'TRUST_PROXY_HEADERS',
  ]) {
    vi.stubEnv(name, undefined);
  }
});
afterEach(() => vi.unstubAllEnvs());

async function statusOf(
  headers: Record<string, string>,
  { method = 'GET', path = '/api/folders' } = {},
) {
  const request = new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers: { host: 'localhost:3000', ...headers },
  });
  return (await proxy(request)).status;
}

describe('the origin of a write', () => {
  const write = { method: 'POST' };

  it.each([
    ['a page of another site', { 'sec-fetch-site': 'cross-site' }],
    ['a page on another port', { 'sec-fetch-site': 'same-site' }],
    ['another origin, without Sec-Fetch-Site', { origin: 'http://localhost:4000' }],
    ['an opaque origin', { origin: 'null' }],
  ])('is refused for %s', async (_name, headers) => {
    expect(await statusOf(headers, write)).toBe(403);
    expect(await statusOf(headers, { method: 'DELETE' })).toBe(403);
    expect(await statusOf(headers, { method: 'POST', path: '/' })).toBe(403);
  });

  it.each([
    ['this site', { 'sec-fetch-site': 'same-origin' }],
    ['this site, without Sec-Fetch-Site', { origin: 'http://localhost:3000' }],
    ['the user', { 'sec-fetch-site': 'none' }],
    ['a client that is not a browser', {}],
    [
      'this site behind a proxy that forwards the host',
      { origin: SITE, host: 'openmaic:3000', 'x-forwarded-host': 'openmaic.example.com' },
    ],
  ])('is accepted for %s', async (_name, headers) => {
    expect(await statusOf(headers, write)).toBe(200);
  });

  it('accepts the configured site behind a proxy that changes the host', async () => {
    const headers = { origin: SITE, host: '127.0.0.1:3000' };
    expect(await statusOf(headers, write)).toBe(403);
    vi.stubEnv('OPENMAIC_APP_ORIGIN', SITE);
    expect(await statusOf(headers, write)).toBe(200);
  });

  it('is not checked for reads or for the signed gateway route', async () => {
    const headers = { 'sec-fetch-site': 'cross-site' };
    expect(await statusOf(headers, { path: '/auth/callback' })).toBe(200);
    const gateway = { method: 'POST', path: '/api/sandbox/preview/resolve' };
    expect(await statusOf(headers, gateway)).toBe(200);
  });
});

describe('the host name of a personal installation', () => {
  beforeEach(() => vi.stubEnv('OWNER_SINGLE_USER', 'true'));

  it.each([
    'localhost:3000',
    '127.0.0.1:3000',
    '192.168.1.20:3000',
    '[::1]:3000',
    '[fd00::1]',
    'my-laptop:3000',
    'openmaic:3000',
    'My-Laptop.local:3000',
    'openmaic.localhost:3000',
    'host.docker.internal:3000',
    'nas.lan:3000',
    'nas.home.arpa',
  ])('answers to %s', async (host) => {
    expect(await statusOf({ host })).toBe(200);
  });

  it.each([
    'openmaic.example.com',
    '127.0.0.1.example.com',
    'local.example.com',
    'example.',
    'nas.lan.example.com',
    'my-lan.example',
    'home.arpa.example.com',
    'other.arpa',
  ])('does not answer to %s', async (host) => {
    expect(await statusOf({ host })).toBe(403);
    expect(await statusOf({ host }, { path: '/' })).toBe(403);
  });

  it('names the setting in the answer', async () => {
    const request = new NextRequest('http://openmaic.example.com/', {
      headers: { host: 'openmaic.example.com' },
    });
    expect(await (await proxy(request)).text()).toContain('OPENMAIC_APP_ORIGIN');
  });

  it('answers to the configured site', async () => {
    vi.stubEnv('OPENMAIC_APP_ORIGIN', `${SITE}/`);
    expect(await statusOf({ host: 'openmaic.example.com' })).toBe(200);
    expect(await statusOf({ host: 'other.example.com' })).toBe(403);
  });

  it('reads the forwarded host only behind a trusted proxy', async () => {
    const forwarded = { host: 'openmaic:3000', 'x-forwarded-host': 'openmaic.example.com' };
    expect(await statusOf(forwarded)).toBe(200);
    vi.stubEnv('TRUST_PROXY_HEADERS', 'true');
    expect(await statusOf(forwarded)).toBe(403);
    vi.stubEnv('OPENMAIC_APP_ORIGIN', SITE);
    expect(await statusOf(forwarded)).toBe(200);
  });

  it('is not checked for the health route, with an access code, or for other owners', async () => {
    const headers = { host: 'openmaic.example.com' };
    expect(await statusOf(headers, { path: '/api/health' })).toBe(200);
    vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
    expect(await statusOf(headers, { path: '/' })).toBe(200);
    vi.stubEnv('ACCESS_CODE', undefined);
    vi.stubEnv('OWNER_SINGLE_USER', 'false');
    expect(await statusOf(headers)).toBe(200);
  });
});

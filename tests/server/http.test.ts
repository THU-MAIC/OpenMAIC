import { describe, expect, it } from 'vitest';

import {
  appendCookie,
  deleteCookie,
  getCookie,
  getCurrentRequestHeaders,
  getSearchParams,
  getUrl,
  jsonResponse,
  redirectResponse,
  runWithRequestHeaders,
  serializeCookie,
} from '@/lib/server/http';

const requestWith = (cookie: string) => new Request('http://a.example/', { headers: { cookie } });

describe('responses', () => {
  it('answers JSON with the status and headers given', async () => {
    const response = jsonResponse({ a: 1 }, { status: 201, headers: { 'x-a': 'b' } });
    expect(response.status).toBe(201);
    expect(response.headers.get('x-a')).toBe('b');
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ a: 1 });
  });

  it('redirects with headers that can still be changed', () => {
    const response = redirectResponse('/next?a=1', 303, { 'cache-control': 'no-store' });
    appendCookie(response, 'a', '1');
    appendCookie(response, 'b', '2');
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/next?a=1');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
    expect(redirectResponse('/').status).toBe(307);
  });

  it('reads the address of a request', () => {
    const request = new Request('https://a.example/b?c=d');
    expect(getUrl(request).pathname).toBe('/b');
    expect(getSearchParams(request).get('c')).toBe('d');
  });
});

describe('cookies', () => {
  it('reads back what it wrote', () => {
    const value = 'a b;c="d"=é';
    const [pair] = serializeCookie('session', value).split(';');
    expect(getCookie(requestWith(`other=1; ${pair}; session2=no`), 'session')).toBe(value);
    expect(getCookie(requestWith('other=1'), 'session')).toBeUndefined();
    expect(getCookie(new Request('http://a.example/'), 'session')).toBeUndefined();
    expect(getCookie(requestWith('session=100%'), 'session')).toBe('100%');
  });

  it('writes the attributes', () => {
    expect(
      serializeCookie('a', '1', {
        path: '/x',
        domain: 'a.example',
        maxAge: 60,
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
      }),
    ).toBe('a=1; Path=/x; Domain=a.example; Max-Age=60; HttpOnly; Secure; SameSite=Lax');
  });

  it('refuses names and attributes that would add others', () => {
    expect(() => serializeCookie('a;b', '1')).toThrow(TypeError);
    expect(() => serializeCookie('a', '1', { path: '/; Domain=b.example' })).toThrow(TypeError);
  });

  it('clears a cookie where it was set', () => {
    const response = new Response(null);
    deleteCookie(response, 'a', { path: '/x' });
    expect(response.headers.getSetCookie()).toEqual([
      'a=; Path=/x; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    ]);
  });
});

it('keeps the headers of concurrent requests apart, and has none outside of one', async () => {
  const seen = await Promise.all(
    ['a', 'b'].map((name) =>
      runWithRequestHeaders(new Headers({ name }), async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return getCurrentRequestHeaders()?.get('name');
      }),
    ),
  );
  expect(seen).toEqual(['a', 'b']);
  expect(getCurrentRequestHeaders()).toBeUndefined();
});

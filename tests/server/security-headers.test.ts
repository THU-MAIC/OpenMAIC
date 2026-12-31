import { describe, expect, it } from 'vitest';

import { buildFrameSecurityHeaders } from '@/lib/server/frame-security';
import { staticFileHeaders } from '@/lib/server/static-headers';

const headers = (ancestors?: string) =>
  Object.fromEntries(buildFrameSecurityHeaders(ancestors).map(({ key, value }) => [key, value]));

describe('who may frame the pages', () => {
  it.each([undefined, '', '   \t  '])('is this origin only when the setting is %j', (value) => {
    expect(headers(value)).toEqual({
      'X-Frame-Options': 'SAMEORIGIN',
      'Content-Security-Policy': "frame-ancestors 'self'",
    });
  });

  it.each([
    ['https://partner.example.com', 'https://partner.example.com'],
    [
      '  https://a.example.com   https://b.example.com  ',
      'https://a.example.com https://b.example.com',
    ],
  ])('is also %j, for which X-Frame-Options has no word', (value, origins) => {
    expect(headers(value)).toEqual({
      'Content-Security-Policy': `frame-ancestors 'self' ${origins}`,
    });
  });
});

describe('the files of public/', () => {
  it('lets browsers reuse provider logos instead of revalidating each one', () => {
    const cache = staticFileHeaders('/logos/openai.svg')['cache-control'];
    expect(cache).toMatch(/max-age=[1-9]/);
    expect(cache).not.toContain('immutable');
  });

  it('has browsers check the papercraft player for changes, not the pinned libraries', () => {
    const cors = { 'access-control-allow-origin': '*' };
    expect(staticFileHeaders('/vendor/interactive/three@0.1/three.js')).toEqual({
      ...cors,
      'cache-control': 'public, max-age=31536000, immutable',
    });
    expect(staticFileHeaders('/vendor/interactive/popbook@1.0.0/popbook.js')).toEqual({
      ...cors,
      'cache-control': 'no-cache',
    });
  });

  it('leaves the rest as it is', () => {
    expect(staticFileHeaders('/favicon.ico')).toEqual({});
    expect(staticFileHeaders('/logos')).toEqual({});
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextConfig } from 'next';
import { PHASE_DEVELOPMENT_SERVER } from 'next/constants';

async function loadConfig(): Promise<NextConfig> {
  vi.resetModules();
  const mod = await import('@/next.config');
  return mod.default(PHASE_DEVELOPMENT_SERVER);
}

describe('Security response headers', () => {
  afterEach(() => {
    delete process.env.ALLOWED_FRAME_ANCESTORS;
  });

  describe('default (no ALLOWED_FRAME_ANCESTORS)', () => {
    it('nextConfig.headers() is defined', async () => {
      const config = await loadConfig();
      expect(config.headers).toBeDefined();
      expect(typeof config.headers).toBe('function');
    });

    it('includes X-Frame-Options SAMEORIGIN on all routes', async () => {
      const config = await loadConfig();
      const headerGroups = await config.headers!();
      const allRouteGroup = headerGroups.find((g) => g.source === '/(.*)')!;

      expect(allRouteGroup).toBeDefined();
      expect(allRouteGroup.headers).toContainEqual({
        key: 'X-Frame-Options',
        value: 'SAMEORIGIN',
      });
    });

    it("includes Content-Security-Policy frame-ancestors 'self'", async () => {
      const config = await loadConfig();
      const headerGroups = await config.headers!();
      const allRouteGroup = headerGroups.find((g) => g.source === '/(.*)')!;

      expect(allRouteGroup).toBeDefined();
      expect(allRouteGroup.headers).toContainEqual({
        key: 'Content-Security-Policy',
        value: "frame-ancestors 'self'",
      });
    });
  });

  describe('with ALLOWED_FRAME_ANCESTORS', () => {
    it('appends allowed origins to frame-ancestors', async () => {
      process.env.ALLOWED_FRAME_ANCESTORS = 'https://partner.example.com';
      const config = await loadConfig();
      const headerGroups = await config.headers!();
      const allRouteGroup = headerGroups.find((g) => g.source === '/(.*)')!;

      expect(allRouteGroup.headers).toContainEqual({
        key: 'Content-Security-Policy',
        value: "frame-ancestors 'self' https://partner.example.com",
      });
    });

    it('omits X-Frame-Options when custom ancestors are set', async () => {
      process.env.ALLOWED_FRAME_ANCESTORS = 'https://partner.example.com';
      const config = await loadConfig();
      const headerGroups = await config.headers!();
      const allRouteGroup = headerGroups.find((g) => g.source === '/(.*)')!;

      const xfo = allRouteGroup.headers.find((h) => h.key === 'X-Frame-Options');
      expect(xfo).toBeUndefined();
    });

    it('supports multiple space-separated origins and normalizes extra whitespace', async () => {
      process.env.ALLOWED_FRAME_ANCESTORS = '  https://a.example.com   https://b.example.com  ';
      const config = await loadConfig();
      const headerGroups = await config.headers!();
      const allRouteGroup = headerGroups.find((g) => g.source === '/(.*)')!;

      expect(allRouteGroup.headers).toContainEqual({
        key: 'Content-Security-Policy',
        value: "frame-ancestors 'self' https://a.example.com https://b.example.com",
      });
      expect(allRouteGroup.headers.find((h) => h.key === 'X-Frame-Options')).toBeUndefined();
    });

    it('falls back to SAMEORIGIN when ALLOWED_FRAME_ANCESTORS is whitespace-only', async () => {
      process.env.ALLOWED_FRAME_ANCESTORS = '   \t  ';
      const config = await loadConfig();
      const headerGroups = await config.headers!();
      const allRouteGroup = headerGroups.find((g) => g.source === '/(.*)')!;

      expect(allRouteGroup.headers).toEqual([
        { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
        { key: 'Content-Security-Policy', value: "frame-ancestors 'self'" },
      ]);
    });
  });

  it('lets browsers reuse provider logos instead of revalidating each one', async () => {
    const headerGroups = await (await loadConfig()).headers!();
    const logos = headerGroups.find((g) => g.source === '/logos/:path*');
    const cache = logos?.headers.find((h) => h.key === 'Cache-Control')?.value ?? '';
    expect(cache).toMatch(/max-age=[1-9]/);
    expect(cache).not.toContain('immutable');
  });

  it('has browsers check the papercraft player for changes, not the pinned libraries', async () => {
    const headerGroups = await (await loadConfig()).headers!();
    const cacheRules = headerGroups.flatMap(({ source, headers }) =>
      headers
        .filter(({ key }) => key === 'Cache-Control' && source.startsWith('/vendor/interactive/'))
        .map(({ value }) => [source, value]),
    );
    // Next applies matching rules in order, so the last one decides.
    expect(cacheRules).toEqual([
      ['/vendor/interactive/:path*', 'public, max-age=31536000, immutable'],
      ['/vendor/interactive/popbook@1.0.0/:path*', 'no-cache'],
    ]);
  });
});

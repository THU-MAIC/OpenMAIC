import { afterEach, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ metadata: {} as unknown, viewport: {} as unknown }));
vi.mock('@/host/web', () => ({
  HostProviders: () => null,
  errorSentences: {},
  get metadata() {
    return host.metadata;
  },
  get viewport() {
    return host.viewport;
  },
}));
const request = vi.hoisted(() => ({ domain: '' }));
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers({ host: request.domain })),
  cookies: vi.fn(),
}));
vi.mock('geist/font/sans', () => ({ GeistSans: {} }));
vi.mock('geist/font/mono', () => ({ GeistMono: {} }));

import { headers } from 'next/headers';
import { generateMetadata, generateViewport } from '@/app/layout';

afterEach(() => {
  host.metadata = {};
  host.viewport = {};
  vi.clearAllMocks();
});

it('is the default, with a fixed value over it, without reading the request', async () => {
  const standard = await generateMetadata();
  expect(standard.title).toBe('OpenMAIC');
  expect(standard.description).toContain('open-source');
  host.metadata = { title: 'Our school' };
  expect(await generateMetadata()).toEqual({ ...standard, title: 'Our school' });
  expect(headers).not.toHaveBeenCalled();
});

it('can go by the domain of each request', async () => {
  host.metadata = async () => {
    const domain = (await headers()).get('host');
    return { title: domain, openGraph: { images: `https://${domain}/share.png` } };
  };
  for (const domain of ['north.example.com', 'south.example.com']) {
    request.domain = domain;
    expect(await generateMetadata()).toMatchObject({
      title: domain,
      description: expect.stringContaining('open-source'),
      openGraph: { images: `https://${domain}/share.png` },
    });
  }
});

it('takes the viewport in the same way', async () => {
  const standard = { width: 'device-width', initialScale: 1 };
  expect(await generateViewport()).toEqual(standard);
  host.viewport = () => ({ themeColor: '#0f766e' });
  expect(await generateViewport()).toEqual({ ...standard, themeColor: '#0f766e' });
});

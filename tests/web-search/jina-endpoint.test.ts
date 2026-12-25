import { describe, expect, it } from 'vitest';
import { jina } from '@/lib/web-fetch/providers/jina';
import {
  JINA_READER_DEFAULT_BASE_URL,
  JINA_SEARCH_DEFAULT_BASE_URL,
  isOfficialJinaBaseUrl,
  jinaEndpoint,
} from '@/lib/web-search/jina-endpoint';
import { WEB_SEARCH_PROVIDERS, isOfficialWebSearchBaseUrl } from '@/lib/web-search/constants';

describe('Jina AI endpoints shared by search and fetch', () => {
  it.each(['https://s.jina.ai', 'https://s.jina.ai/', 'https://r.jina.ai', 'https://r.jina.ai/'])(
    'maps official cloud hosts to the requested tool: %s',
    (base) => {
      expect(jinaEndpoint(base, 'search')).toBe('https://s.jina.ai/');
      expect(jinaEndpoint(base, 'reader')).toBe('https://r.jina.ai/');
    },
  );

  it('preserves a custom deployment gateway host, path prefix, and explicit trailing slash', () => {
    expect(jinaEndpoint('https://proxy.example.com/jina/reader/', 'reader')).toBe(
      'https://proxy.example.com/jina/reader/',
    );
    expect(jinaEndpoint('https://proxy.example.com/jina/reader', 'reader')).toBe(
      'https://proxy.example.com/jina/reader',
    );
    expect(jinaEndpoint('https://proxy.example.com/jina/search/', 'search')).toBe(
      'https://proxy.example.com/jina/search/',
    );
    expect(jinaEndpoint('https://proxy.example.com/jina/search', 'search')).toBe(
      'https://proxy.example.com/jina/search',
    );
    expect(jinaEndpoint('http://10.0.0.5:3002', 'search')).toBe('http://10.0.0.5:3002/');
  });

  it.each([
    'https://s.jina.ai?key=secret',
    'https://user:pass@r.jina.ai',
    'https://r.jina.ai#fragment',
    'ftp://s.jina.ai',
  ])('refuses ambiguous bases: %s', (base) => {
    expect(() => jinaEndpoint(base, 'search')).toThrow(/Invalid/);
    expect(() => jinaEndpoint(base, 'reader')).toThrow(/Invalid/);
    expect(isOfficialJinaBaseUrl(base)).toBe(false);
  });

  it('accepts the same official workspace bases for search and fetch', () => {
    expect(WEB_SEARCH_PROVIDERS.jina.defaultBaseUrl).toBe(JINA_SEARCH_DEFAULT_BASE_URL);
    expect(jina.defaultBaseUrl).toBe(JINA_READER_DEFAULT_BASE_URL);
    for (const base of [
      'https://s.jina.ai',
      'https://s.jina.ai/',
      'https://r.jina.ai',
      'https://r.jina.ai/',
    ]) {
      expect(isOfficialWebSearchBaseUrl('jina', base)).toBe(true);
      expect(jina.acceptsWorkspaceBaseUrl?.(base)).toBe(true);
    }
    for (const base of [
      'https://jina.internal.example',
      'https://s.jina.ai/extra',
      'https://r.jina.ai/extra',
      'https://s.jina.ai.evil.example',
      'http://s.jina.ai',
    ]) {
      expect(isOfficialWebSearchBaseUrl('jina', base)).toBe(false);
      expect(jina.acceptsWorkspaceBaseUrl?.(base)).toBe(false);
    }
  });
});

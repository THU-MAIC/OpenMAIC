import { describe, expect, it } from 'vitest';

import { runtimeEndpoint } from '@/lib/server/runtime-forward/endpoint';

const KEY = 'k'.repeat(40);
const env = (url?: string, key: string | undefined = KEY) => ({
  OPENMAIC_RUNTIME_URL: url,
  OPENMAIC_RUNTIME_SERVICE_KEY: key,
});

describe('the Runtime the web server calls', () => {
  it('is the configured one, with or without a path prefix', () => {
    expect(runtimeEndpoint(env('http://127.0.0.1:4000/'))).toEqual({
      url: 'http://127.0.0.1:4000',
      serviceKey: KEY,
    });
    expect(runtimeEndpoint(env('https://runtime.internal/openmaic/')).url).toBe(
      'https://runtime.internal/openmaic',
    );
  });

  it.each([
    ['no URL', env(undefined), 'OPENMAIC_RUNTIME_URL to its address'],
    ['no key', env('http://127.0.0.1:4000', ''), 'the same OPENMAIC_RUNTIME_SERVICE_KEY on both'],
    ['a short key', env('http://127.0.0.1:4000', 'short'), 'OPENMAIC_RUNTIME_SERVICE_KEY'],
    ['not a URL', env('127.0.0.1:4000'), 'OPENMAIC_RUNTIME_URL'],
    ['another protocol', env('ftp://127.0.0.1'), 'must be an http or https address'],
    ['credentials', env('http://user:pass@127.0.0.1'), 'without credentials'],
    ['a query', env('http://127.0.0.1/?a=1'), 'without credentials, query'],
  ])('refuses to start with %s', (_name, settings, message) => {
    expect(() => runtimeEndpoint(settings)).toThrow(message);
  });
});

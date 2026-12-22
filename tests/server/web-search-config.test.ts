import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';

async function deployment(config: ModelConfigFile | null) {
  const { setDeploymentConfigForTests } = await import('@/lib/server/model-config/runtime');
  if (!config) {
    setDeploymentConfigForTests();
    return;
  }
  setDeploymentConfigForTests({
    layer: { source: 'deployment', config },
    legacy: false,
    notices: [],
  });
}

describe('server web search config', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    delete process.env.TAVILY_API_KEY;
    delete process.env.TAVILY_BASE_URL;
    delete process.env.EXA_API_KEY;
    delete process.env.EXA_BASE_URL;
    delete process.env.FIRECRAWL_API_KEY;
    delete process.env.FIRECRAWL_BASE_URL;
    delete process.env.JINA_API_KEY;
    delete process.env.JINA_BASE_URL;
    delete process.env.BOCHA_API_KEY;
    delete process.env.BOCHA_BASE_URL;
    delete process.env.BRAVE_API_KEY;
    delete process.env.BRAVE_BASE_URL;
    delete process.env.BAIDU_API_KEY;
    delete process.env.BAIDU_BASE_URL;
    delete process.env.WEB_SEARCH_MINIMAX_API_KEY;
    delete process.env.WEB_SEARCH_MINIMAX_BASE_URL;
    delete process.env.WEB_SEARCH_CLAUDE_API_KEY;
    delete process.env.WEB_SEARCH_CLAUDE_BASE_URL;
    delete process.env.WEB_SEARCH_CLAUDE_MODELS;
    delete process.env.SEARXNG_BASE_URL;
    delete process.env.KIMI_API_KEY;
    delete process.env.KIMI_BASE_URL;
    delete process.env.WEB_SEARCH_KIMI_ENABLED;
    await deployment(null);
  });

  afterEach(() => deployment(null));

  it('rejects client-controlled base URLs outside the provider allowlist', async () => {
    const { resolveSafeClientWebSearchBaseUrl } = await import('@/lib/server/web-search-config');

    expect(() =>
      resolveSafeClientWebSearchBaseUrl('bocha', 'http://127.0.0.1:3000/internal'),
    ).toThrow('Unsupported Bocha base URL');
  });

  it('allows official Bocha client base URLs', async () => {
    const { resolveSafeClientWebSearchBaseUrl } = await import('@/lib/server/web-search-config');

    expect(resolveSafeClientWebSearchBaseUrl('bocha', 'https://api.bochaai.com/v1')).toBe(
      'https://api.bochaai.com/v1',
    );
  });

  it('allows the web-search base URL every built-in token plan writes to client settings', async () => {
    const { resolveSafeClientWebSearchBaseUrl } = await import('@/lib/server/web-search-config');
    const { TOKEN_PLAN_PRESETS } = await import('@/lib/config/token-plan-presets');
    const targets = TOKEN_PLAN_PRESETS.flatMap((preset) =>
      preset.modalities.webSearch ? [preset.modalities.webSearch] : [],
    );

    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      expect(
        resolveSafeClientWebSearchBaseUrl(
          target.providerId as Parameters<typeof resolveSafeClientWebSearchBaseUrl>[0],
          target.baseUrl,
        ),
      ).toBe(target.baseUrl.replace(/\/+$/, ''));
    }
    expect(() =>
      resolveSafeClientWebSearchBaseUrl('bocha', 'https://tokendance.space/gateway/other'),
    ).toThrow('Unsupported Bocha base URL');
  });

  it.each([
    ['exa', 'exa', 'https://proxy.example.com/exa', 'exa-server-key'],
    ['firecrawl', 'firecrawl', 'https://firecrawl.example.com', 'fc-server-key'],
    ['jina', 'jina', 'https://jina.example.com', 'jina-server-key'],
    ['tinyfish', 'tinyfish', 'https://tinyfish.example.com', 'tf-server-key'],
    ['minimax-search', 'minimax', 'https://api.minimaxi.com', 'minimax-server-key'],
    ['searxng', 'searxng', 'http://search.example.com:6060', undefined],
  ])(
    'resolves the %s backend from the webSearch slot',
    async (preset, providerId, baseUrl, apiKey) => {
      await deployment({
        providers: { search: { preset, baseUrl, apiKey } },
        slots: { webSearch: 'search' },
      });
      const { resolveClassroomWebSearchConfig } = await import('@/lib/server/web-search-config');
      expect(await resolveClassroomWebSearchConfig(null)).toMatchObject({
        providerId,
        baseUrl,
        apiKey: apiKey ?? '',
      });
    },
  );

  it('allows official MiniMax client base URLs', async () => {
    const { resolveSafeClientWebSearchBaseUrl } = await import('@/lib/server/web-search-config');

    expect(
      resolveSafeClientWebSearchBaseUrl(
        'minimax',
        'https://api.minimaxi.com/v1/coding_plan/search',
      ),
    ).toBe('https://api.minimaxi.com/v1/coding_plan/search');
  });

  it('allows official Claude client base URLs and rejects others', async () => {
    const { resolveSafeClientWebSearchBaseUrl } = await import('@/lib/server/web-search-config');

    expect(resolveSafeClientWebSearchBaseUrl('claude', 'https://api.anthropic.com/v1')).toBe(
      'https://api.anthropic.com/v1',
    );
    expect(resolveSafeClientWebSearchBaseUrl('claude', 'https://api.anthropic.com/')).toBe(
      'https://api.anthropic.com',
    );
    expect(() =>
      resolveSafeClientWebSearchBaseUrl('claude', 'https://evil.example.com/v1'),
    ).toThrow('Unsupported Claude base URL');
  });

  it('allows the official TinyFish client base URL and rejects others', async () => {
    const { resolveSafeClientWebSearchBaseUrl } = await import('@/lib/server/web-search-config');

    expect(resolveSafeClientWebSearchBaseUrl('tinyfish', 'https://api.search.tinyfish.ai/')).toBe(
      'https://api.search.tinyfish.ai',
    );
    for (const url of [
      'https://api.search.tinyfish.ai.evil.com',
      'http://api.search.tinyfish.ai',
      'https://x@api.search.tinyfish.ai',
      'https://api.search.tinyfish.ai/other',
    ]) {
      expect(() => resolveSafeClientWebSearchBaseUrl('tinyfish', url)).toThrow(
        'Unsupported TinyFish base URL',
      );
    }
  });

  it('allows official Jina AI client base URLs and rejects others', async () => {
    const { resolveSafeClientWebSearchBaseUrl } = await import('@/lib/server/web-search-config');

    expect(resolveSafeClientWebSearchBaseUrl('jina', 'https://s.jina.ai')).toBe(
      'https://s.jina.ai',
    );
    expect(resolveSafeClientWebSearchBaseUrl('jina', 'https://r.jina.ai/')).toBe(
      'https://r.jina.ai',
    );
    expect(() => resolveSafeClientWebSearchBaseUrl('jina', 'https://evil.example.com')).toThrow(
      'Unsupported Jina AI base URL',
    );
  });

  it.each([
    'http://127.0.0.1:6060',
    'http://localhost:6060',
    'http://169.254.169.254',
    'http://192.168.161.100:6060/search',
  ])('rejects client-supplied SearXNG base URLs (%s)', async (baseUrl) => {
    const { resolveSafeClientWebSearchBaseUrl } = await import('@/lib/server/web-search-config');

    expect(() => resolveSafeClientWebSearchBaseUrl('searxng', baseUrl)).toThrow(
      'Unsupported SearXNG base URL',
    );
  });
});

describe('Kimi official search bases', () => {
  it.each([
    'https://api.moonshot.cn/v1',
    'https://api.moonshot.ai/v1',
    'https://api.kimi.com/coding/v1',
    'https://api.kimi.ai/coding/v1',
  ])('accepts %s', async (baseUrl) => {
    const { resolveSafeClientWebSearchBaseUrl } = await import('@/lib/server/web-search-config');
    expect(resolveSafeClientWebSearchBaseUrl('kimi', baseUrl)).toBe(baseUrl);
  });
  it('rejects lookalike endpoints', async () => {
    const { resolveSafeClientWebSearchBaseUrl } = await import('@/lib/server/web-search-config');
    expect(() =>
      resolveSafeClientWebSearchBaseUrl('kimi', 'https://api.kimi.com.openmaic.test/coding/v1'),
    ).toThrow('Unsupported Kimi base URL');
  });
});

describe('chat-only Kimi search requests', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('KIMI_API_KEY', 'operator-chat-key');
    vi.stubEnv('WEB_SEARCH_KIMI_ENABLED', '');
    vi.stubEnv('TAVILY_API_KEY', '');
    vi.stubEnv('SEARXNG_BASE_URL', '');
  });

  it('does not select the operator chat account when no search slot is assigned', async () => {
    const { resolveClassroomWebSearchConfig } = await import('@/lib/server/web-search-config');
    expect(await resolveClassroomWebSearchConfig(null)).toBeUndefined();
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const searchWithBochaMock = vi.hoisted(() => vi.fn());
const searchWithBraveMock = vi.hoisted(() => vi.fn());
const searchWithClaudeMock = vi.hoisted(() => vi.fn());
const searchWithBaiduMock = vi.hoisted(() => vi.fn());
const searchWithTavilyMock = vi.hoisted(() => vi.fn());
const searchWithDeepSeekMock = vi.hoisted(() => vi.fn());
const searchWithKimiMock = vi.hoisted(() => vi.fn());
const searchWithMiniMaxMock = vi.hoisted(() => vi.fn());
const searchWithDoubaoMock = vi.hoisted(() => vi.fn());
const searchWithExaMock = vi.hoisted(() => vi.fn());
const searchWithFirecrawlMock = vi.hoisted(() => vi.fn());
const searchWithJinaMock = vi.hoisted(() => vi.fn());
const searchWithSearxngMock = vi.hoisted(() => vi.fn());
const searchWithTinyFishMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/web-search/bocha', () => ({
  searchWithBocha: searchWithBochaMock,
}));

vi.mock('@/lib/web-search/brave', () => ({
  searchWithBrave: searchWithBraveMock,
}));

vi.mock('@/lib/web-search/claude', () => ({
  searchWithClaude: searchWithClaudeMock,
}));

vi.mock('@/lib/web-search/baidu', () => ({
  searchWithBaidu: searchWithBaiduMock,
}));

vi.mock('@/lib/web-search/tavily', () => ({
  searchWithTavily: searchWithTavilyMock,
}));

vi.mock('@/lib/web-search/deepseek', () => ({ searchWithDeepSeek: searchWithDeepSeekMock }));

vi.mock('@/lib/web-search/kimi', () => ({ searchWithKimi: searchWithKimiMock }));

vi.mock('@/lib/web-search/minimax', () => ({
  searchWithMiniMax: searchWithMiniMaxMock,
}));

vi.mock('@/lib/web-search/doubao', () => ({
  searchWithDoubao: searchWithDoubaoMock,
}));

vi.mock('@/lib/web-search/exa', () => ({
  searchWithExa: searchWithExaMock,
}));

vi.mock('@/lib/web-search/firecrawl', () => ({
  searchWithFirecrawl: searchWithFirecrawlMock,
}));

vi.mock('@/lib/web-search/jina', () => ({
  searchWithJina: searchWithJinaMock,
}));

vi.mock('@/lib/web-search/searxng', () => ({
  searchWithSearxng: searchWithSearxngMock,
}));

vi.mock('@/lib/web-search/tinyfish', () => ({
  searchWithTinyFish: searchWithTinyFishMock,
}));

import { searchWeb } from '@/lib/web-search';
import { WEB_SEARCH_PROVIDERS } from '@/lib/web-search/constants';
import { getWebSearchAdapter, WEB_SEARCH_REGISTRY } from '@/lib/web-search/registry';
import type { WebSearchProviderId } from '@/lib/web-search/types';

describe('searchWeb', () => {
  beforeEach(() => {
    searchWithBochaMock.mockReset();
    searchWithBraveMock.mockReset();
    searchWithClaudeMock.mockReset();
    searchWithBaiduMock.mockReset();
    searchWithTavilyMock.mockReset();
    searchWithMiniMaxMock.mockReset();
    searchWithKimiMock.mockReset();
    searchWithDoubaoMock.mockReset();
    searchWithExaMock.mockReset();
    searchWithFirecrawlMock.mockReset();
    searchWithJinaMock.mockReset();
    searchWithSearxngMock.mockReset();
    searchWithTinyFishMock.mockReset();
  });

  it('dispatches Tavily provider requests', async () => {
    searchWithTavilyMock.mockResolvedValueOnce({
      answer: 'tavily answer',
      sources: [],
      query: 'q',
      responseTime: 0.1,
    });

    await expect(searchWeb({ providerId: 'tavily', query: 'q', apiKey: 'key' })).resolves.toEqual({
      answer: 'tavily answer',
      sources: [],
      query: 'q',
      responseTime: 0.1,
    });
    expect(searchWithTavilyMock).toHaveBeenCalledWith({
      query: 'q',
      apiKey: 'key',
      maxResults: undefined,
      baseUrl: undefined,
    });
    expect(searchWithBochaMock).not.toHaveBeenCalled();
  });

  it('dispatches Bocha provider requests', async () => {
    searchWithBochaMock.mockResolvedValueOnce({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.2,
    });

    await expect(
      searchWeb({
        providerId: 'bocha',
        query: 'q',
        apiKey: 'key',
        maxResults: 20,
        baseUrl: 'https://api.bocha.cn',
      }),
    ).resolves.toEqual({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.2,
    });
    expect(searchWithBochaMock).toHaveBeenCalledWith({
      query: 'q',
      apiKey: 'key',
      maxResults: 20,
      baseUrl: 'https://api.bocha.cn',
    });
    expect(searchWithTavilyMock).not.toHaveBeenCalled();
  });

  it('dispatches Exa provider requests', async () => {
    searchWithExaMock.mockResolvedValueOnce({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.2,
    });

    await expect(
      searchWeb({
        providerId: 'exa',
        query: 'q',
        apiKey: 'exa-key',
        maxResults: 8,
        baseUrl: 'https://api.exa.ai',
      }),
    ).resolves.toEqual({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.2,
    });
    expect(searchWithExaMock).toHaveBeenCalledWith({
      query: 'q',
      apiKey: 'exa-key',
      maxResults: 8,
      baseUrl: 'https://api.exa.ai',
    });
  });

  it('dispatches Firecrawl provider requests', async () => {
    searchWithFirecrawlMock.mockResolvedValueOnce({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.2,
    });

    await expect(
      searchWeb({
        providerId: 'firecrawl',
        query: 'q',
        apiKey: 'fc-key',
        maxResults: 8,
        baseUrl: 'https://api.firecrawl.dev',
      }),
    ).resolves.toEqual({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.2,
    });
    expect(searchWithFirecrawlMock).toHaveBeenCalledWith({
      query: 'q',
      apiKey: 'fc-key',
      maxResults: 8,
      baseUrl: 'https://api.firecrawl.dev',
    });
  });

  it('dispatches Jina AI provider requests', async () => {
    searchWithJinaMock.mockResolvedValueOnce({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.2,
    });

    await expect(
      searchWeb({
        providerId: 'jina',
        query: 'q',
        apiKey: 'jina-key',
        maxResults: 8,
        baseUrl: 'https://s.jina.ai',
      }),
    ).resolves.toEqual({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.2,
    });
    expect(searchWithJinaMock).toHaveBeenCalledWith({
      query: 'q',
      apiKey: 'jina-key',
      maxResults: 8,
      baseUrl: 'https://s.jina.ai',
    });
  });

  it('dispatches Claude provider requests with the selected model', async () => {
    searchWithClaudeMock.mockResolvedValueOnce({
      answer: 'claude answer',
      sources: [],
      query: 'q',
      responseTime: 0.4,
    });

    await expect(
      searchWeb({
        providerId: 'claude',
        query: 'q',
        apiKey: 'sk-key',
        maxResults: 5,
        baseUrl: 'https://api.anthropic.com/v1',
        claudeModelId: 'claude-opus-5',
      }),
    ).resolves.toEqual({
      answer: 'claude answer',
      sources: [],
      query: 'q',
      responseTime: 0.4,
    });
    expect(searchWithClaudeMock).toHaveBeenCalledWith({
      query: 'q',
      apiKey: 'sk-key',
      modelId: 'claude-opus-5',
      maxResults: 5,
      baseUrl: 'https://api.anthropic.com/v1',
    });
    expect(searchWithTavilyMock).not.toHaveBeenCalled();
  });

  it('dispatches Claude provider requests without a model (adapter default applies)', async () => {
    searchWithClaudeMock.mockResolvedValueOnce({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.1,
    });

    await searchWeb({ providerId: 'claude', query: 'q', apiKey: 'sk-key' });
    expect(searchWithClaudeMock).toHaveBeenCalledWith({
      query: 'q',
      apiKey: 'sk-key',
      modelId: undefined,
      maxResults: undefined,
      baseUrl: undefined,
    });
  });

  it('dispatches Brave provider requests without an API key', async () => {
    searchWithBraveMock.mockResolvedValueOnce({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.3,
    });

    await expect(searchWeb({ providerId: 'brave', query: 'q' })).resolves.toEqual({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.3,
    });
    expect(searchWithBraveMock).toHaveBeenCalledWith({
      query: 'q',
      maxResults: undefined,
      baseUrl: undefined,
    });
  });

  it('dispatches MiniMax provider requests', async () => {
    searchWithMiniMaxMock.mockResolvedValueOnce({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.5,
    });

    await expect(
      searchWeb({
        providerId: 'minimax',
        query: 'q',
        apiKey: 'minimax-key',
        maxResults: 5,
        baseUrl: 'https://api.minimaxi.com',
      }),
    ).resolves.toEqual({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.5,
    });
    expect(searchWithMiniMaxMock).toHaveBeenCalledWith({
      query: 'q',
      apiKey: 'minimax-key',
      maxResults: 5,
      baseUrl: 'https://api.minimaxi.com',
    });
  });

  it('dispatches Doubao provider requests', async () => {
    searchWithDoubaoMock.mockResolvedValueOnce({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.6,
    });

    await expect(
      searchWeb({
        providerId: 'doubao',
        query: 'q',
        apiKey: 'ark-key',
        maxResults: 10,
        baseUrl: 'https://open.feedcoopapi.com',
      }),
    ).resolves.toEqual({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.6,
    });
    expect(searchWithDoubaoMock).toHaveBeenCalledWith({
      query: 'q',
      apiKey: 'ark-key',
      maxResults: 10,
      baseUrl: 'https://open.feedcoopapi.com',
    });
    expect(searchWithMiniMaxMock).not.toHaveBeenCalled();
  });

  it('dispatches SearXNG provider requests with base URL only', async () => {
    searchWithSearxngMock.mockResolvedValueOnce({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.6,
    });

    await expect(
      searchWeb({
        providerId: 'searxng',
        query: 'q',
        maxResults: 8,
        baseUrl: 'http://192.168.161.100:6060',
      }),
    ).resolves.toEqual({
      answer: '',
      sources: [],
      query: 'q',
      responseTime: 0.6,
    });
    expect(searchWithSearxngMock).toHaveBeenCalledWith({
      query: 'q',
      maxResults: 8,
      baseUrl: 'http://192.168.161.100:6060',
    });
  });

  it('threads the caller AbortSignal through every registered provider adapter', async () => {
    const signal = new AbortController().signal;
    const result = { answer: '', sources: [], query: 'q', responseTime: 0.1 };
    const cases: Array<{
      providerId: Parameters<typeof searchWeb>[0]['providerId'];
      adapter: ReturnType<typeof vi.fn>;
      baseUrl?: string;
    }> = [
      { providerId: 'tavily', adapter: searchWithTavilyMock },
      { providerId: 'exa', adapter: searchWithExaMock },
      { providerId: 'firecrawl', adapter: searchWithFirecrawlMock },
      { providerId: 'jina', adapter: searchWithJinaMock },
      { providerId: 'tinyfish', adapter: searchWithTinyFishMock },
      { providerId: 'bocha', adapter: searchWithBochaMock },
      { providerId: 'brave', adapter: searchWithBraveMock },
      { providerId: 'baidu', adapter: searchWithBaiduMock },
      { providerId: 'claude', adapter: searchWithClaudeMock },
      { providerId: 'kimi', adapter: searchWithKimiMock },
      { providerId: 'deepseek', adapter: searchWithDeepSeekMock },
      { providerId: 'minimax', adapter: searchWithMiniMaxMock },
      { providerId: 'doubao', adapter: searchWithDoubaoMock },
      {
        providerId: 'searxng',
        adapter: searchWithSearxngMock,
        baseUrl: 'http://192.168.161.100:6060',
      },
    ];

    for (const testCase of cases) {
      testCase.adapter.mockResolvedValueOnce(result);
      await searchWeb({
        providerId: testCase.providerId,
        query: 'q',
        apiKey: 'key',
        baseUrl: testCase.baseUrl,
        signal,
      });
      expect(testCase.adapter).toHaveBeenLastCalledWith(expect.objectContaining({ signal }));
    }
  });

  it('registers an adapter for every cataloged web search provider', () => {
    expect(Object.keys(WEB_SEARCH_REGISTRY).sort()).toEqual(
      Object.keys(WEB_SEARCH_PROVIDERS).sort(),
    );
  });

  it('rejects unknown and inherited prototype provider ids', async () => {
    expect(getWebSearchAdapter('toString')).toBeUndefined();
    expect(getWebSearchAdapter('constructor')).toBeUndefined();
    expect(getWebSearchAdapter(123)).toBeUndefined();

    await expect(
      searchWeb({ providerId: 'unknown' as WebSearchProviderId, query: 'q' }),
    ).rejects.toThrow('Unsupported web search provider: unknown');
    await expect(
      searchWeb({ providerId: 'toString' as WebSearchProviderId, query: 'q' }),
    ).rejects.toThrow('Unsupported web search provider: toString');
  });
});

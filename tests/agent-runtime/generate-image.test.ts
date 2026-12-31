import { afterEach, describe, expect, it, vi } from 'vitest';
import { Check } from 'typebox/value';

import { MAX_REMOTE_IMAGE_BYTES } from '@/lib/server/bounded-download';

const mocks = vi.hoisted(() => ({
  recordGenerationUsage: vi.fn().mockResolvedValue(undefined),
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/server/usage-storage', () => ({
  recordGenerationUsage: mocks.recordGenerationUsage,
}));
vi.mock('node:fs', () => ({ promises: { mkdir: mocks.mkdir, writeFile: mocks.writeFile } }));
vi.mock('@/lib/server/ssrf-guard', () => ({ validateUrlForSSRF: async () => null }));
// These tests cover storage and lifecycle; the provider-URL download policy
// (HTTPS, strict public addresses, pinned transport) is covered in
// tests/server/provider-result-fetch.test.ts. Delegate to the stubbed fetch.
vi.mock('@/lib/server/provider-result-fetch', () => ({
  fetchProviderResultUrl: (url: string, init?: { signal?: AbortSignal }) =>
    globalThis.fetch(url, init),
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => mocks.log }));

import {
  buildGenerateImageTool,
  defaultPersistGeneratedImage,
  GenerateImageParams,
} from '@/lib/server/agent-runtime/generate-image';
import { createFakeAssetStore } from './_fake-asset-store';

describe('generate_image tool', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('validates prompt and the supported aspect ratios', () => {
    expect(
      Check(GenerateImageParams, {
        stageId: 'stage-owner',
        prompt: 'A microscope',
        aspectRatio: '16:9',
      }),
    ).toBe(true);
    expect(
      Check(GenerateImageParams, {
        stageId: 'stage-owner',
        prompt: 'A microscope',
        aspectRatio: '1:1',
      }),
    ).toBe(true);
    expect(
      Check(GenerateImageParams, {
        stageId: 'stage-owner',
        prompt: 'A microscope',
        aspectRatio: '4:3',
      }),
    ).toBe(true);
    expect(Check(GenerateImageParams, { prompt: 'A microscope', aspectRatio: '16:9' })).toBe(false);
    expect(
      Check(GenerateImageParams, { stageId: 'stage-owner', prompt: '', aspectRatio: '16:9' }),
    ).toBe(false);
    expect(
      Check(GenerateImageParams, {
        stageId: 'stage-owner',
        prompt: 'A microscope',
        aspectRatio: '9:16',
      }),
    ).toBe(false);
  });

  it('fails loudly when no server image provider is configured', async () => {
    const tool = buildGenerateImageTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredProviders: () => ({}),
    });

    const result = (await tool.execute(
      'call-1',
      { stageId: 'stage-owner', prompt: 'A microscope' },
      undefined,
    )) as {
      isError?: boolean;
      content: { text: string }[];
      details: Record<string, unknown>;
    };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no server image provider is available');
    expect(result.details).toMatchObject({
      stageId: 'stage-owner',
      sessionId: 'session-owner',
      reason: 'no-provider',
    });
  });

  it('fails loudly when the server resolves no model for a model-bearing provider', async () => {
    const generateConfiguredImage = vi.fn();
    const tool = buildGenerateImageTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredProviders: () => ({ 'openai-image': { models: [] } }),
      resolveProviderConfig: () => ({
        providerId: 'openai-image',
        apiKey: 'test-key',
        baseUrl: 'https://api.openai.com/v1',
        model: undefined,
      }),
      generateConfiguredImage,
    });

    const result = (await tool.execute(
      'call-1',
      { stageId: 'stage-owner', prompt: 'A microscope' },
      undefined,
    )) as { isError?: boolean; content: { text: string }[]; details: Record<string, unknown> };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no model is configured');
    expect(result.details.reason).toBe('missing-model');
    // Never a silent adapter default: the provider is not called.
    expect(generateConfiguredImage).not.toHaveBeenCalled();
  });

  it('honors a pre-aborted tool call before resolving owner scope or doing I/O', async () => {
    const controller = new AbortController();
    controller.abort();
    const generateConfiguredImage = vi.fn();
    const tool = buildGenerateImageTool({
      getConfiguredProviders: () => ({ 'openai-image': {} }),
      generateConfiguredImage,
    });

    await expect(
      tool.execute('call-1', { stageId: 'stage-owner', prompt: 'A microscope' }, controller.signal),
    ).rejects.toThrow('aborted');
    expect(generateConfiguredImage).not.toHaveBeenCalled();
  });

  it('generates, stores in the asset pool and returns the allocated id under the bound course scope', async () => {
    vi.stubEnv('DEFAULT_IMAGE_PROVIDER', 'openai-image');
    const generated = {
      base64: Buffer.from('real-image-bytes').toString('base64'),
      width: 1024,
      height: 576,
    };
    const generateConfiguredImage = vi.fn().mockResolvedValue(generated);
    const pool = createFakeAssetStore();
    const tool = buildGenerateImageTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredProviders: () => ({ 'openai-image': { models: ['gpt-image-1'] } }),
      resolveProviderConfig: () => ({
        providerId: 'openai-image',
        apiKey: 'test-key',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-image-1',
      }),
      generateConfiguredImage,
      // The real default persist, against a store rather than a database: the
      // assertions below are about what the tool writes and returns, so the
      // byte path under test has to be the production one.
      persistGeneratedImage: (input) => defaultPersistGeneratedImage(input, pool.store),
    });

    const result = (await tool.execute(
      'call-1',
      {
        stageId: 'stage-owner',
        prompt: 'A microscope',
        aspectRatio: '16:9',
        styleHint: 'editorial photo',
      },
      undefined,
    )) as {
      isError?: boolean;
      content: { text: string }[];
      details: { src: string; width: number; height: number };
    };

    expect(result.isError).toBeUndefined();
    expect(generateConfiguredImage).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'openai-image',
        model: 'gpt-image-1',
      }),
      expect.objectContaining({
        prompt: 'A microscope\nStyle direction: editorial photo',
        aspectRatio: '16:9',
        // An OpenAI id the catalog does not list gets the provider's sizes.
        width: 1536,
        height: 864,
        stageId: 'stage-owner',
        signal: expect.any(AbortSignal),
      }),
    );
    // The bytes went to the asset pool, under the run owner's asset
    // principal, carrying the course they belong to; nothing was written to
    // the local classroom-media directory.
    expect(pool.puts).toEqual([
      {
        principalKey: 'owner:user:test-owner',
        bytes: Buffer.from('real-image-bytes'),
        type: 'image/png',
        meta: { contentType: 'image/png', stageId: 'stage-owner', kind: 'image' },
      },
    ]);
    expect(mocks.writeFile).not.toHaveBeenCalled();
    // Success details are provider-neutral: no provider id leaks into the
    // transcript. The vendor choice stays in the server-side log, correlated
    // by the tool-call id. The src the model receives is the id the pool
    // allocated, which `patch_stage` writes verbatim onto an element -- that
    // write is what commits the allocation.
    expect(result.details).toEqual({
      src: 'ast_fake_1',
      width: 1024,
      height: 576,
    });
    expect(result.content[0].text).toContain(result.details.src);
    expect(mocks.recordGenerationUsage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'image', quantity: 1 }),
    );
    expect(mocks.log.info).toHaveBeenCalledWith(
      expect.stringMatching(/call-1[\s\S]*provider=openai-image/),
    );
  });

  describe('GPT Image 2 sizing', () => {
    function gptImage2Tool(model: string) {
      const generateConfiguredImage = vi.fn().mockResolvedValue({
        base64: Buffer.from('real-image-bytes').toString('base64'),
        width: 1536,
        height: 1024,
      });
      const pool = createFakeAssetStore();
      const tool = buildGenerateImageTool({
        sessionId: 'session-owner',
        ownerId: 'user:test-owner',
        getConfiguredProviders: () => ({ 'openai-image': { models: [model] } }),
        resolveProviderConfig: () => ({
          providerId: 'openai-image',
          apiKey: 'test-key',
          model,
        }),
        generateConfiguredImage,
        persistGeneratedImage: (input) => defaultPersistGeneratedImage(input, pool.store),
      });
      return { tool, generateConfiguredImage };
    }

    // The tool sizes requests with the same per-model rules as the generation
    // step, so GPT Image 2 never receives the generic 1024x576 that falls
    // below its minimum pixel count. Unset is the tool's 16:9 default.
    it.each([
      { aspectRatio: undefined, width: 1536, height: 864 },
      { aspectRatio: '16:9' as const, width: 1536, height: 864 },
      { aspectRatio: '4:3' as const, width: 1536, height: 1152 },
      { aspectRatio: '1:1' as const, width: 1024, height: 1024 },
    ])(
      'sends $width x $height for aspect ratio $aspectRatio',
      async ({ aspectRatio, width, height }) => {
        const { tool, generateConfiguredImage } = gptImage2Tool('gpt-image-2');

        const result = (await tool.execute(
          'call-1',
          {
            stageId: 'stage-owner',
            prompt: 'A microscope',
            ...(aspectRatio ? { aspectRatio } : {}),
          },
          undefined,
        )) as { isError?: boolean };

        expect(result.isError).toBeUndefined();
        expect(generateConfiguredImage).toHaveBeenCalledWith(
          expect.objectContaining({ model: 'gpt-image-2' }),
          expect.objectContaining({ width, height }),
        );
      },
    );

    it('applies to the resolved snapshot model, not only the alias', async () => {
      const { tool, generateConfiguredImage } = gptImage2Tool('gpt-image-2-2026-04-21');

      await tool.execute(
        'call-1',
        { stageId: 'stage-owner', prompt: 'A microscope', aspectRatio: '16:9' },
        undefined,
      );

      expect(generateConfiguredImage).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-image-2-2026-04-21' }),
        expect.objectContaining({ width: 1536, height: 864 }),
      );
    });

    it('refuses a size the model does not take before calling the provider', async () => {
      const { tool, generateConfiguredImage } = gptImage2Tool('gpt-image-2');

      const result = (await tool.execute(
        'call-1',
        // Outside the tool's schema, as a caller that skips validation sends it.
        { stageId: 'stage-owner', prompt: 'A microscope', aspectRatio: '3:2' as never },
        undefined,
      )) as { isError?: boolean; content: { text: string }[]; details: Record<string, unknown> };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        'Unsupported image size: aspect ratio "3:2" is not supported (supported: 16:9, 4:3, 1:1, 9:16).',
      );
      expect(result.details.reason).toBe('invalid-options');
      expect(generateConfiguredImage).not.toHaveBeenCalled();
    });
  });

  it('refuses to store generated bytes without the run owner', async () => {
    const pool = createFakeAssetStore();
    await expect(
      defaultPersistGeneratedImage(
        {
          result: { base64: Buffer.from('bytes').toString('base64'), width: 1, height: 1 },
          stageId: 'stage-owner',
          signal: new AbortController().signal,
        },
        pool.store,
      ),
    ).rejects.toThrow('without the run owner');
    expect(pool.puts).toEqual([]);
  });

  it('fails loudly when the generated image exceeds the byte cap', async () => {
    const oversized = {
      base64: Buffer.alloc(MAX_REMOTE_IMAGE_BYTES + 1).toString('base64'),
      width: 1024,
      height: 576,
    };
    await expect(
      defaultPersistGeneratedImage({
        result: oversized,
        stageId: 'stage-owner',
        ownerId: 'user:test-owner',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(`exceeds the ${MAX_REMOTE_IMAGE_BYTES}-byte limit`);
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('materializes a provider-hosted URL into the asset pool', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(Buffer.from('real-image-bytes'), {
          headers: { 'content-type': 'image/jpeg' },
        }),
      ),
    );
    const pool = createFakeAssetStore();
    await expect(
      defaultPersistGeneratedImage(
        {
          result: { url: 'https://cdn.example.com/generated/photo.jpg', width: 1024, height: 576 },
          stageId: 'stage-owner',
          ownerId: 'user:test-owner',
          signal: new AbortController().signal,
        },
        pool.store,
      ),
    ).resolves.toBe('ast_fake_1');
    // The provider's content type travels to the entry, so the bytes are
    // served back as what they are.
    expect(pool.puts[0]).toMatchObject({
      bytes: Buffer.from('real-image-bytes'),
      type: 'image/jpeg',
      meta: { contentType: 'image/jpeg', stageId: 'stage-owner', kind: 'image' },
    });
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('records the media type the adapter reported for inline bytes', async () => {
    // Inline bytes carry no `Content-Type`, so the adapter that received them is
    // the only thing that knows what they are. Recording a constant instead
    // would store a Grok JPEG as a PNG — served back as the wrong content type
    // and written to disk under a `.png` extension. The URL path above reads
    // this from the response headers.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const pool = createFakeAssetStore();
    await expect(
      defaultPersistGeneratedImage(
        {
          result: {
            base64: jpeg.toString('base64'),
            mimeType: 'image/jpeg',
            width: 1024,
            height: 576,
          },
          stageId: 'stage-owner',
          ownerId: 'user:test-owner',
          signal: new AbortController().signal,
        },
        pool.store,
      ),
    ).resolves.toBe('ast_fake_1');
    expect(pool.puts[0]).toMatchObject({
      bytes: jpeg,
      type: 'image/jpeg',
      meta: { contentType: 'image/jpeg', stageId: 'stage-owner', kind: 'image' },
    });
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('falls back to image/png for inline bytes whose adapter reported no type', async () => {
    // Every adapter that predates the field omits it, and PNG is what this path
    // recorded for all of them.
    const pool = createFakeAssetStore();
    await expect(
      defaultPersistGeneratedImage(
        {
          result: {
            base64: Buffer.from('real-image-bytes').toString('base64'),
            width: 1,
            height: 1,
          },
          stageId: 'stage-owner',
          ownerId: 'user:test-owner',
          signal: new AbortController().signal,
        },
        pool.store,
      ),
    ).resolves.toBe('ast_fake_1');
    expect(pool.puts[0]).toMatchObject({
      type: 'image/png',
      meta: { contentType: 'image/png', stageId: 'stage-owner', kind: 'image' },
    });
  });

  it('fails the call with a readable error and writes nothing when the store is full', async () => {
    const pool = createFakeAssetStore({ full: true });
    const generateConfiguredImage = vi.fn().mockResolvedValue({
      base64: Buffer.from('real-image-bytes').toString('base64'),
      width: 1024,
      height: 576,
    });
    const tool = buildGenerateImageTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredProviders: () => ({ 'openai-image': { models: ['gpt-image-1'] } }),
      resolveProviderConfig: () => ({
        providerId: 'openai-image',
        apiKey: 'test-key',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-image-1',
      }),
      generateConfiguredImage,
      persistGeneratedImage: (input) => defaultPersistGeneratedImage(input, pool.store),
    });

    const result = (await tool.execute(
      'call-1',
      { stageId: 'stage-owner', prompt: 'A microscope' },
      undefined,
    )) as { isError?: boolean; content: { text: string }[]; details: Record<string, unknown> };

    // The model is told what happened in terms it can act on, and is told
    // nothing was saved -- no src, no half-written element, and above all no
    // fallback to a second storage model.
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('asset storage is full');
    expect(result.content[0].text).toContain('Nothing was saved');
    expect(result.details).toEqual({
      stageId: 'stage-owner',
      reason: 'ASSET_QUOTA_EXCEEDED',
    });
    expect(result.details.src).toBeUndefined();
    expect(pool.puts).toEqual([]);
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('skips a force-disabled provider in the selector even when it has a key', async () => {
    const generateConfiguredImage = vi.fn().mockResolvedValue({
      base64: Buffer.from('real-image-bytes').toString('base64'),
      width: 1024,
      height: 576,
    });
    const tool = buildGenerateImageTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      // openai-image is force-disabled (`{ disabled: true }`); seedream is the
      // only enabled entry, so the selector must pick seedream (#665).
      getConfiguredProviders: () => ({
        'openai-image': { disabled: true, models: ['gpt-image-1'] },
        seedream: { models: ['doubao-seedream-5-0-260128'] },
      }),
      resolveProviderConfig: () => ({
        providerId: 'seedream',
        apiKey: 'test-key',
        baseUrl: 'https://ark.cn-beijing.volces.com',
        model: 'doubao-seedream-5-0-260128',
      }),
      generateConfiguredImage,
      persistGeneratedImage: (input) =>
        defaultPersistGeneratedImage(input, createFakeAssetStore().store),
    });

    const result = (await tool.execute(
      'call-1',
      { stageId: 'stage-owner', prompt: 'A microscope' },
      undefined,
    )) as { isError?: boolean };

    expect(result.isError).toBeUndefined();
    expect(generateConfiguredImage).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'seedream' }),
      expect.anything(),
    );
  });

  it('does not select a force-disabled provider, whatever DEFAULT_IMAGE_PROVIDER names', async () => {
    // DEFAULT_IMAGE_PROVIDER now only shapes the translated image slot
    // (legacy-config); the tool itself never reads it.
    vi.stubEnv('DEFAULT_IMAGE_PROVIDER', 'openai-image');
    const generateConfiguredImage = vi.fn();
    const tool = buildGenerateImageTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      // openai-image is configured but force-disabled: the call must fail
      // instead of using the disabled provider (#665).
      getConfiguredProviders: () => ({ 'openai-image': { disabled: true } }),
      generateConfiguredImage,
    });

    const result = (await tool.execute(
      'call-1',
      { stageId: 'stage-owner', prompt: 'A microscope' },
      undefined,
    )) as { isError?: boolean; content: { text: string }[]; details: Record<string, unknown> };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no server image provider is available');
    expect(result.details.reason).toBe('no-provider');
    expect(generateConfiguredImage).not.toHaveBeenCalled();
  });

  it('keeps provider identity and raw errors out of tool results (server log only)', async () => {
    const generateConfiguredImage = vi
      .fn()
      .mockRejectedValue(new Error('s3://internal-bucket-xyz quota exceeded'));
    const tool = buildGenerateImageTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredProviders: () => ({ 'openai-image': { models: ['gpt-image-1'] } }),
      resolveProviderConfig: () => ({
        providerId: 'openai-image',
        apiKey: 'test-key',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-image-1',
      }),
      generateConfiguredImage,
    });

    const result = (await tool.execute(
      'call-1',
      { stageId: 'stage-owner', prompt: 'A microscope' },
      undefined,
    )) as { isError?: boolean; content: { text: string }[]; details: Record<string, unknown> };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Image generation failed.');
    expect(result.content[0].text).not.toContain('openai-image');
    expect(result.content[0].text).not.toContain('internal-bucket');
    expect(result.details).toEqual({ stageId: 'stage-owner', reason: 'provider-or-storage-error' });
    // The provider id and the raw exception stay in the server-side log,
    // correlated by the tool-call id.
    expect(mocks.log.error).toHaveBeenCalledWith(
      expect.stringMatching(/call-1[\s\S]*provider=openai-image[\s\S]*internal-bucket/),
      expect.any(Error),
    );
  });

  it('allows keyless custom openai-compatible-image connections when apiKeyOptional is true', async () => {
    const pool = createFakeAssetStore();
    const generateConfiguredImage = vi.fn().mockResolvedValue({
      base64: Buffer.from('custom-image-bytes').toString('base64'),
      width: 1344,
      height: 768,
    });
    const tool = buildGenerateImageTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      imageConnection: {
        providerId: 'openai-image',
        serviceId: 'my-flux',
        modelId: 'flux-schnell',
        baseUrl: 'https://images.example.com/v1',
        managed: false,
        userEndpoint: true,
        apiKeyOptional: true,
        trustsModelCatalogue: false,
        origin: 'configuration',
      },
      generateConfiguredImage,
      persistGeneratedImage: (input) => defaultPersistGeneratedImage(input, pool.store),
    });

    const result = (await tool.execute(
      'call-keyless',
      { stageId: 'stage-owner', prompt: 'A solar system diagram', aspectRatio: '16:9' },
      undefined,
    )) as { isError?: boolean; details: Record<string, unknown> };

    expect(result.isError).toBeUndefined();
    expect(generateConfiguredImage).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'openai-image',
        apiKey: '',
        apiKeyOptional: true,
        trustsModelCatalogue: false,
        baseUrl: 'https://images.example.com/v1',
        model: 'flux-schnell',
      }),
      expect.objectContaining({
        aspectRatio: '16:9',
      }),
    );
  });

  it('rechecks the task grant after provider config resolves and before the provider call', async () => {
    const order: string[] = [];
    const generateConfiguredImage = vi.fn(async () => {
      order.push('provider');
      return { base64: Buffer.from('real-image-bytes').toString('base64'), width: 1, height: 1 };
    });
    const tool = buildGenerateImageTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredProviders: () => ({ 'openai-image': { models: ['gpt-image-1'] } }),
      resolveProviderConfig: async () => {
        order.push('config');
        return {
          providerId: 'openai-image',
          apiKey: 'test-key',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-image-1',
        };
      },
      beforeRequest: async () => {
        order.push('grant');
      },
      generateConfiguredImage,
      persistGeneratedImage: (input) =>
        defaultPersistGeneratedImage(input, createFakeAssetStore().store),
    });

    const result = (await tool.execute(
      'call-order',
      { stageId: 'stage-owner', prompt: 'A microscope' },
      undefined,
    )) as { isError?: boolean };

    expect(result.isError).toBeUndefined();
    expect(order).toEqual(['config', 'grant', 'provider']);
  });

  it('does not call the provider when the task grant is revoked during provider config resolution', async () => {
    const generateConfiguredImage = vi.fn();
    let granted = true;
    const tool = buildGenerateImageTool({
      sessionId: 'session-owner',
      ownerId: 'user:test-owner',
      getConfiguredProviders: () => ({ 'openai-image': { models: ['gpt-image-1'] } }),
      resolveProviderConfig: async () => {
        // The host revokes the grant while the provider configuration resolves.
        granted = false;
        return {
          providerId: 'openai-image',
          apiKey: 'test-key',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-image-1',
        };
      },
      beforeRequest: async () => {
        if (!granted) throw new Error('TASK_FORBIDDEN');
      },
      generateConfiguredImage,
      persistGeneratedImage: (input) =>
        defaultPersistGeneratedImage(input, createFakeAssetStore().store),
    });

    const result = (await tool.execute(
      'call-revoked',
      { stageId: 'stage-owner', prompt: 'A microscope' },
      undefined,
    )) as { isError?: boolean; details: Record<string, unknown> };

    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      stageId: 'stage-owner',
      reason: 'provider-or-storage-error',
    });
    expect(generateConfiguredImage).not.toHaveBeenCalled();
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import { GET as getCapabilities } from '@/app/api/generate-classroom/capabilities/route';
import { GET as getHealth } from '@/app/api/health/route';
import { DOCUMENT_MIME_TYPES } from '@/lib/document/mime';
import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';
import { WORKBENCH_MATERIAL_MIME_TYPES } from '@/lib/workbench/material-upload-policy';
import { middleware } from '@/middleware';

const config = vi.hoisted(() => ({
  pdf: {} as Record<string, object>,
  // The machine's own ffmpeg must not decide what this suite sees.
  mediaProviders: [] as unknown[],
}));

vi.mock('@/lib/document', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document')>()),
  getMediaExtractorProviders: () => config.mediaProviders,
}));

vi.mock('@/lib/server/provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/provider-config')>()),
  getServerWebSearchProviders: () => ({ tavily: { disabled: false } }),
  getServerImageProviders: () => ({ image: { disabled: true } }),
  getServerVideoProviders: () => ({}),
  getServerTTSProviders: () => ({ tts: { disabled: false } }),
  getServerPDFProviders: () => config.pdf,
  resolveServerMediaExtractorConfig: () => ({ providerId: '', allowEnvFallback: false }),
  resolveServerASRProviderId: () => undefined,
}));

afterEach(() => {
  vi.unstubAllEnvs();
  config.pdf = {};
  config.mediaProviders = [];
});

/** The deployment's slots behind the capabilities these tests expect. */
async function configureSlots(slots: Record<string, unknown>) {
  (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests({
    layer: {
      source: 'deployment',
      config: {
        providers: {
          tv: { preset: 'tavily', apiKey: 'k' },
          mm: { preset: 'minimax-tts', apiKey: 'k' },
        },
        slots,
      } as never,
    },
    legacy: false,
    notices: [],
  });
}
const mimesOf = (formats: Array<{ mime: string }>) => formats.map((format) => format.mime);
const capabilitiesRequest = () =>
  new NextRequest('http://localhost/api/generate-classroom/capabilities');

describe('GET /api/generate-classroom/capabilities', () => {
  it('reports the server capabilities and the extractable upload formats', async () => {
    await configureSlots({ webSearch: 'tv', tts: 'mm', image: null });
    const response = await getCapabilities(capabilitiesRequest());
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body).toEqual({
      success: true,
      capabilities: {
        webSearch: true,
        imageGeneration: false,
        videoGeneration: false,
        tts: true,
      },
      materials: {
        formats: expect.any(Array),
        maxCount: 5,
        maxTotalBytes: 150 * 1024 * 1024,
        maxDocumentBytes: Math.min(
          agentRuntimeConfig.maxDocumentBytes,
          agentRuntimeConfig.maxUploadBytes,
        ),
        maxMediaBytes: agentRuntimeConfig.maxUploadBytes,
      },
    });
    // No extraction service configured (and no ASR for local media): only the
    // self-contained extractors' formats are advertised.
    expect(mimesOf(body.materials.formats)).toEqual([
      'application/pdf',
      DOCUMENT_MIME_TYPES.pptx,
      'text/plain',
      'text/markdown',
    ]);
    expect(body.materials.formats).toContainEqual({
      id: 'pdf',
      mime: 'application/pdf',
      extensions: ['.pdf'],
    });
    expect(body.materials.formats).toContainEqual({
      id: 'pptx',
      mime: DOCUMENT_MIME_TYPES.pptx,
      extensions: ['.pptx'],
    });
    expect(body.materials.formats).toContainEqual({
      id: 'markdown',
      mime: 'text/markdown',
      extensions: ['.md', '.markdown'],
    });
  });

  it("adds the formats of the document slot's service, within the upload whitelist", async () => {
    const runtime = await import('@/lib/server/model-config/runtime');
    runtime.setDeploymentConfigForTests({
      layer: {
        source: 'deployment',
        config: {
          providers: { mc: { preset: 'mineru-cloud', apiKey: 'k' } },
          slots: { document: 'mc' },
        },
      },
      legacy: false,
      notices: [],
    });
    const body = await (await getCapabilities(capabilitiesRequest())).json();
    const mimes = mimesOf(body.materials.formats);
    expect(mimes).toEqual(
      expect.arrayContaining([
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'image/png',
      ]),
    );
    for (const mime of mimes) expect(WORKBENCH_MATERIAL_MIME_TYPES).toContain(mime);
  });

  it('advertises video but not audio for an ASR-backed media extractor without server ASR', async () => {
    config.mediaProviders = [
      {
        id: 'local-ffmpeg',
        displayName: 'Local ffmpeg',
        version: '1',
        supportedMimeTypes: ['video/mp4', 'audio/mpeg'],
        capabilities: {},
        requiresServerASR: true,
        availability: async () => ({ available: true }),
        extract: vi.fn(),
      },
    ];
    const body = await (await getCapabilities(capabilitiesRequest())).json();
    const mimes = mimesOf(body.materials.formats);
    expect(mimes).toContain('video/mp4');
    expect(mimes).not.toContain('audio/mpeg');
  });

  it('reports the same capabilities as /api/health', async () => {
    await configureSlots({ webSearch: 'tv', tts: 'mm', image: null });
    const [capabilities, health] = await Promise.all([
      getCapabilities(capabilitiesRequest()).then((response) => response.json()),
      getHealth().then((response) => response.json()),
    ]);
    expect(capabilities.capabilities).toEqual(health.capabilities);
  });

  it('sits behind the access-code gate', async () => {
    vi.stubEnv('ACCESS_CODE', 'capabilities-test-secret');
    const gated = await middleware(
      new NextRequest('http://localhost/api/generate-classroom/capabilities'),
    );
    expect(gated.status).toBe(401);
  });

  it('answers a refused credential or workspace service as the owner routes do, not 500', async () => {
    const runtime = await import('@/lib/server/model-config/runtime');
    const { InvalidOwnerCredentialError } = await import('@/lib/server/identity/resolve');
    await configureSlots({});
    const spy = vi.spyOn(runtime, 'requestWorkspaceId');
    try {
      spy.mockRejectedValueOnce(new InvalidOwnerCredentialError());
      expect((await getCapabilities(capabilitiesRequest())).status).toBe(401);

      vi.stubEnv('DATABASE_URL', 'postgres://test');
      runtime.setWorkspaceLayerLoaderForTests(async () => ({
        source: 'workspace',
        config: {
          providers: { mc: { preset: 'mineru-cloud', apiKey: 'k', baseUrl: 'https://1.1.1.1' } },
          slots: { document: 'mc' },
        },
      }));
      spy.mockResolvedValueOnce('user:alice');
      expect((await getCapabilities(capabilitiesRequest())).status).toBe(403);
    } finally {
      runtime.setWorkspaceLayerLoaderForTests();
      spy.mockRestore();
    }
  });
});

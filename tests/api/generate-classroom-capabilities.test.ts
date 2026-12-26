import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import { GET as getCapabilities } from '@/app/api/generate-classroom/capabilities/route';
import { GET as getHealth } from '@/app/api/health/route';
import { DOCUMENT_MIME_TYPES } from '@/lib/document/mime';
import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';
import { WORKBENCH_MATERIAL_MIME_TYPES } from '@/lib/workbench/material-upload-policy';
import { proxy } from '@/proxy';
import type { Principal } from '@/runtime/contract/generated/sdk';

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

/** The Runtime's handler in this process, as the forward would reach it. */
const forward = vi.hoisted(() => ({ asked: [] as Principal[] }));
vi.mock('@/lib/server/runtime-forward/forward', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/runtime-forward/forward')>()),
  callRuntime: vi.fn(async ({ principal }: { principal: Principal }) => {
    forward.asked.push(principal);
    const { getGenerationOptions } = await import('@/runtime/handlers/usage');
    const result = await getGenerationOptions({ caller: { principal } } as never);
    if (result.kind === 'json') return Response.json(result.body, { status: result.status });
    if (result.kind !== 'error') throw new Error(`unexpected ${result.kind}`);
    return Response.json({ error: result.error }, { status: result.status });
  }),
}));

afterEach(() => {
  forward.asked.length = 0;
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
    const gated = await proxy(
      new NextRequest('http://localhost/api/generate-classroom/capabilities'),
    );
    expect(gated.status).toBe(401);
  });

  it('answers a refused credential or workspace service as the owner routes do, not 500', async () => {
    const runtime = await import('@/lib/server/model-config/runtime');
    const identity = await import('@/lib/server/identity/resolve');
    await configureSlots({});
    const spy = vi.spyOn(identity, 'resolveRequestOwner');
    try {
      spy.mockResolvedValueOnce({ ok: false, reason: 'invalid' } as never);
      const refused = await getCapabilities(capabilitiesRequest());
      expect(refused.status).toBe(401);
      expect(forward.asked).toEqual([]);

      vi.stubEnv('DATABASE_URL', 'postgres://test');
      runtime.setWorkspaceLayerLoaderForTests(async () => ({
        source: 'workspace',
        config: {
          providers: { mc: { preset: 'mineru-cloud', apiKey: 'k', baseUrl: 'https://1.1.1.1' } },
          slots: { document: 'mc' },
        },
      }));
      spy.mockResolvedValueOnce(ownerOutcome('user:alice', 'verified'));
      const forbidden = await getCapabilities(capabilitiesRequest());
      expect(forbidden.status).toBe(403);
      await expect(forbidden.json()).resolves.toMatchObject({ success: false });
    } finally {
      runtime.setWorkspaceLayerLoaderForTests();
      spy.mockRestore();
    }
  });

  it('answers an identity that was claimed like a new one, with what the deployment can do', async () => {
    await configureSlots({ webSearch: 'tv' });
    const identity = await import('@/lib/server/identity/resolve');
    const retirement = await import('@/lib/server/identity/retirement');
    const owner = vi
      .spyOn(identity, 'resolveRequestOwner')
      .mockResolvedValueOnce(ownerOutcome('anon:old', 'unverified-legacy'));
    const retired = vi.spyOn(retirement, 'isOwnerKnownRetired').mockResolvedValue(true);
    try {
      const response = await getCapabilities(capabilitiesRequest());
      expect(response.status).toBe(200);
      expect((await response.json()).capabilities.webSearch).toBe(true);
      expect(forward.asked).toMatchObject([{ ownerId: 'anon:old', assurance: 'minted' }]);
    } finally {
      retired.mockRestore();
      owner.mockRestore();
    }
  });

  it('says to try again while the Runtime is away', async () => {
    const { callRuntime, RuntimeUnavailableError } =
      await import('@/lib/server/runtime-forward/forward');
    vi.mocked(callRuntime).mockRejectedValueOnce(new RuntimeUnavailableError());
    const response = await getCapabilities(capabilitiesRequest());
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    await expect(response.json()).resolves.toMatchObject({ errorCode: 'RUNTIME_UNAVAILABLE' });
  });
});

function ownerOutcome(ownerId: string, assurance: 'verified' | 'unverified-legacy') {
  const kind = ownerId.startsWith('anon:') ? ('anonymous' as const) : ('user' as const);
  return { ok: true as const, principal: { ownerId, kind, roles: new Set<string>(), assurance } };
}

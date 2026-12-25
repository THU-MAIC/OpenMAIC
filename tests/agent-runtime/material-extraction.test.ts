import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import {
  PgAgentSessionStore,
  ensureAgentSessionSchema,
  type Queryable,
} from '@openmaic/storage/agent-session/pg';
import {
  PgAgentSessionMaterialStore,
  ensureAgentSessionMaterialSchema,
} from '@openmaic/storage/material/pg';

vi.mock('@/lib/persistence/owner-merges', async (original) => ({
  ...(await original<typeof import('@/lib/persistence/owner-merges')>()),
  canonicalizeStoredOwner: async (ownerId: string) => `current-${ownerId}`,
}));

import type { GenerationRunHooks } from '@/lib/server/generation-run-hooks';
import {
  configureGenerationRunHooks,
  resetGenerationRunHooksForTests,
} from '@/lib/server/generation-run-hooks/registry';
import { buildMaterialTools } from '@/lib/server/agent-runtime/material-tools';
import {
  decodeMediaAssetData,
  planSourceExtraction,
  runSourceExtraction,
  extractClaimedSessionMaterial,
} from '@/lib/server/material-extraction/extract';
import { runNextMaterialExtraction } from '@/lib/server/material-extraction/runner';
import { LocalMediaExtractionError } from '@/lib/document/extractors/local-media';
import type { DocumentExtractorProvider, MediaExtractorProvider } from '@/lib/document';
import { getDocumentExtractorManifestEntry } from '@/lib/document/extractors/manifest';
import { selfHostedMinerUFailure } from '@/lib/pdf/pdf-providers';
import { materialModelCopy } from '@/lib/server/agent-runtime/material-model-copy';

function mediaProvider(
  extract: MediaExtractorProvider['extract'],
  available = true,
): MediaExtractorProvider {
  return {
    id: 'test-media',
    displayName: 'Test media',
    version: '1',
    supportedMimeTypes: ['video/mp4'],
    capabilities: {
      transcript: true,
      keyframes: true,
      synopsis: false,
      ocr: false,
      async: false,
    },
    availability: vi.fn(async () => ({ available })),
    extract,
  };
}

describe('uploaded material extraction lifecycle', () => {
  let db: PGlite | undefined;

  afterEach(async () => {
    await db?.close();
  });

  it('decodes both legacy raw-base64 and data-URL media assets identically', () => {
    const encoded = Buffer.from('prepared-webp').toString('base64');

    expect(decodeMediaAssetData(encoded)).toEqual(Buffer.from('prepared-webp'));
    expect(decodeMediaAssetData(`data:image/webp;base64,${encoded}`)).toEqual(
      Buffer.from('prepared-webp'),
    );
    expect(() => decodeMediaAssetData('data:image/webp,not-base64')).toThrow(
      'Unsupported media asset data URL encoding',
    );
  });

  it('rejects malformed or empty data URLs instead of decoding garbage bytes', () => {
    const encoded = Buffer.from('prepared-webp').toString('base64');

    expect(() => decodeMediaAssetData(`data:image/webp;base64${encoded}`)).toThrow(
      'Malformed media asset data URL',
    );
    expect(decodeMediaAssetData(` data:image/webp;base64,${encoded}`)).toEqual(
      Buffer.from('prepared-webp'),
    );
    expect(() => decodeMediaAssetData('data:image/webp;base64,')).toThrow(
      'Empty media asset data URL payload',
    );
  });

  it('refuses a payload that is not base64, such as an image URL', () => {
    const url = 'https://files.example.com/media/abc';
    expect(() => decodeMediaAssetData(url)).toThrow('Invalid base64 payload');
    expect(() => decodeMediaAssetData(`data:image/png;base64,${url}`)).toThrow(
      'Invalid base64 payload',
    );
    // Wrapped base64 and the URL-safe alphabet still decode.
    expect(decodeMediaAssetData('AQID\nBA==')).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(decodeMediaAssetData('-_8=')).toEqual(Buffer.from([0xfb, 0xff]));
  });

  it('uploads a source, extracts it through the registry, and reads the extracted text', async () => {
    db = new PGlite();
    await db.waitReady;
    await ensureAgentSessionSchema(db);
    await ensureAgentSessionMaterialSchema(db);
    const sessions = new PgAgentSessionStore(db, {
      withTransaction: (body) => db!.transaction((tx: Queryable) => body(tx)),
    });
    const materials = new PgAgentSessionMaterialStore(db);
    await sessions.createSession({ id: 'session-1', ownerId: 'owner-1', prompt: 'p' });
    const source = await materials.createMaterial('session-1', {
      id: 'mat_source',
      kind: 'source',
      title: 'notes.txt',
      rawAssetId: 'ast_raw',
    });
    await materials.enqueueExtraction('session-1', source.id);
    const claim = await materials.claimNextExtraction('worker-1', { leaseTtlMs: 10_000 });
    expect(claim).not.toBeNull();

    const assets = new Map<string, Buffer>();
    const extraction = await extractClaimedSessionMaterial(claim!, {
      resolveSource: async () => ({
        bytes: Buffer.from('The uploaded lesson text.'),
        mime: 'text/plain',
      }),
      configuredProviderIds: () => [],
      putText: async (_sessionId, text) => {
        assets.set('ast_extracted', text);
        return 'ast_extracted';
      },
      complete: materials.completeExtraction.bind(materials),
    });

    const derivative = await materials.getMaterial('session-1', extraction.materialId);
    expect(derivative).toMatchObject({
      kind: 'extraction',
      derivedFrom: source.id,
      textAssetId: 'ast_extracted',
    });
    const read = buildMaterialTools({
      sessionId: 'session-1',
      getMaterial: materials.getMaterial.bind(materials),
      readTextAsset: async (_sessionId, assetId) => assets.get(assetId) ?? null,
    }).find((candidate) => candidate.name === 'read_material') as AgentTool<never, never>;
    const result = await read.execute('read', { materialId: derivative!.id } as never);
    expect((result.content[0] as { text: string }).text).toContain('The uploaded lesson text.');
    expect((await materials.getMaterial('session-1', source.id))?.extraction.status).toBe('done');
  });

  it('settles a rejected extractor as failed with its reason', async () => {
    db = new PGlite();
    await db.waitReady;
    await ensureAgentSessionSchema(db);
    await ensureAgentSessionMaterialSchema(db);
    const sessions = new PgAgentSessionStore(db, {
      withTransaction: (body) => db!.transaction((tx: Queryable) => body(tx)),
    });
    const materials = new PgAgentSessionMaterialStore(db);
    await sessions.createSession({ id: 'session-1', ownerId: 'owner-1', prompt: 'p' });
    await materials.createMaterial('session-1', {
      id: 'mat_source',
      kind: 'source',
      rawAssetId: 'ast_raw',
    });
    await materials.enqueueExtraction('session-1', 'mat_source');

    expect(
      await runNextMaterialExtraction(materials, 'worker-1', async () => {
        throw new Error('extractor rejected input');
      }),
    ).toBe(true);
    expect((await materials.getMaterial('session-1', 'mat_source'))?.extraction).toEqual({
      status: 'failed',
      attempts: 0,
      error: 'extractor rejected input',
    });
  });

  it('requeues an extractor failure with a concrete transient signal', async () => {
    db = new PGlite();
    await db.waitReady;
    await ensureAgentSessionSchema(db);
    await ensureAgentSessionMaterialSchema(db);
    const sessions = new PgAgentSessionStore(db, {
      withTransaction: (body) => db!.transaction((tx: Queryable) => body(tx)),
    });
    const materials = new PgAgentSessionMaterialStore(db);
    await sessions.createSession({ id: 'session-1', ownerId: 'owner-1', prompt: 'p' });
    await materials.createMaterial('session-1', {
      id: 'mat_source',
      kind: 'source',
      rawAssetId: 'ast_raw',
    });
    await materials.enqueueExtraction('session-1', 'mat_source');

    await runNextMaterialExtraction(materials, 'worker-1', async () => {
      const error = new Error('connection reset') as Error & { code: string };
      error.code = 'ECONNRESET';
      throw error;
    });
    expect((await materials.getMaterial('session-1', 'mat_source'))?.extraction).toEqual({
      status: 'pending',
      attempts: 1,
      error: 'connection reset',
    });
  });

  it('persists a media transcript and prepared images through the asset registry', async () => {
    db = new PGlite();
    await db.waitReady;
    await ensureAgentSessionSchema(db);
    await ensureAgentSessionMaterialSchema(db);
    const sessions = new PgAgentSessionStore(db, {
      withTransaction: (body) => db!.transaction((tx: Queryable) => body(tx)),
    });
    const materials = new PgAgentSessionMaterialStore(db);
    await sessions.createSession({ id: 'session-1', ownerId: 'owner-1', prompt: 'p' });
    await materials.createMaterial('session-1', {
      id: 'mat_media',
      kind: 'source',
      title: 'lesson.mp4',
      rawAssetId: 'ast_raw',
    });
    await materials.enqueueExtraction('session-1', 'mat_media');
    const claim = await materials.claimNextExtraction('worker-1', { leaseTtlMs: 10_000 });
    const stored = new Map<string, Buffer>();

    const result = await extractClaimedSessionMaterial(claim!, {
      resolveSource: async () => ({ bytes: Buffer.from('video'), mime: 'video/mp4' }),
      mediaProviders: () => [
        mediaProvider(async () => ({
          metadata: { durationMs: 2_000, providerId: 'test-media' },
          transcript: [{ id: 'segment-1', startMs: 0, endMs: 2_000, text: 'Hello media.' }],
          assets: [
            {
              id: 'frame-1',
              type: 'image',
              mimeType: 'image/webp',
              data: `data:image/webp;base64,${Buffer.from('prepared-webp').toString('base64')}`,
            },
          ],
        })),
      ],
      putText: async (_sessionId, bytes) => {
        stored.set('ast_transcript', bytes);
        return 'ast_transcript';
      },
      putBytes: async (_sessionId, bytes) => {
        stored.set('ast_frame', bytes);
        return 'ast_frame';
      },
      complete: materials.completeExtraction.bind(materials),
    });

    expect(result.text).toContain('[00:00:00.000 - 00:00:02.000] Hello media.');
    expect(stored.get('ast_frame')?.toString()).toBe('prepared-webp');
    const derivatives = (await materials.listMaterials('session-1')).filter(
      (material) => material.derivedFrom === 'mat_media',
    );
    expect(derivatives.map((material) => material.kind).sort()).toEqual(['image', 'transcript']);
  });

  it('retries a transient ASR failure and permanently fails a rejected ASR request', async () => {
    db = new PGlite();
    await db.waitReady;
    await ensureAgentSessionSchema(db);
    await ensureAgentSessionMaterialSchema(db);
    const sessions = new PgAgentSessionStore(db, {
      withTransaction: (body) => db!.transaction((tx: Queryable) => body(tx)),
    });
    const materials = new PgAgentSessionMaterialStore(db);
    await sessions.createSession({ id: 'session-1', ownerId: 'owner-1', prompt: 'p' });
    await materials.createMaterial('session-1', {
      id: 'mat_transient',
      kind: 'source',
      rawAssetId: 'ast_transient',
    });
    await materials.enqueueExtraction('session-1', 'mat_transient');
    await runNextMaterialExtraction(materials, 'worker-1', (claim) =>
      extractClaimedSessionMaterial(claim, {
        resolveSource: async () => ({ bytes: Buffer.from('video'), mime: 'video/mp4' }),
        mediaProviders: () => [
          mediaProvider(async () => {
            throw new LocalMediaExtractionError('ASR HTTP status 503', true);
          }),
        ],
      }),
    );

    expect((await materials.getMaterial('session-1', 'mat_transient'))?.extraction).toEqual({
      status: 'pending',
      attempts: 1,
      error: 'ASR HTTP status 503',
    });
    const retryClaim = await materials.claimNextExtraction('cleanup-worker', {
      leaseTtlMs: 10_000,
    });
    await materials.settleExtractionFailure(
      retryClaim!.material.id,
      'cleanup-worker',
      'stop retrying in this test',
      false,
    );

    await materials.createMaterial('session-1', {
      id: 'mat_permanent',
      kind: 'source',
      rawAssetId: 'ast_permanent',
    });
    await materials.enqueueExtraction('session-1', 'mat_permanent');
    await runNextMaterialExtraction(materials, 'worker-1', (claim) =>
      extractClaimedSessionMaterial(claim, {
        resolveSource: async () => ({ bytes: Buffer.from('video'), mime: 'video/mp4' }),
        mediaProviders: () => [
          mediaProvider(async () => {
            throw new LocalMediaExtractionError('ASR HTTP status 400', false);
          }),
        ],
      }),
    );
    expect((await materials.getMaterial('session-1', 'mat_permanent'))?.extraction).toEqual({
      status: 'failed',
      attempts: 0,
      error: 'ASR HTTP status 400',
    });
  });

  it('fails cleanly with both media enablement paths when no provider is available', async () => {
    db = new PGlite();
    await db.waitReady;
    await ensureAgentSessionSchema(db);
    await ensureAgentSessionMaterialSchema(db);
    const sessions = new PgAgentSessionStore(db, {
      withTransaction: (body) => db!.transaction((tx: Queryable) => body(tx)),
    });
    const materials = new PgAgentSessionMaterialStore(db);
    await sessions.createSession({ id: 'session-1', ownerId: 'owner-1', prompt: 'p' });
    await materials.createMaterial('session-1', {
      id: 'mat_unavailable',
      kind: 'source',
      rawAssetId: 'ast_raw',
    });
    await materials.enqueueExtraction('session-1', 'mat_unavailable');

    await runNextMaterialExtraction(materials, 'worker-1', (claim) =>
      extractClaimedSessionMaterial(claim, {
        resolveSource: async () => ({ bytes: Buffer.from('video'), mime: 'video/mp4' }),
        mediaProviders: () => [mediaProvider(vi.fn(), false)],
      }),
    );

    // The classification extraction made is stored with the settlement (#1880).
    expect((await materials.getMaterial('session-1', 'mat_unavailable'))?.extraction).toEqual({
      status: 'failed',
      attempts: 0,
      error: expect.stringMatching(/Configure AliDocMind credentials.*install ffmpeg.*server ASR/i),
      reasonCode: 'service_unavailable',
    });

    // The model reads that code back in the page's words for the run's
    // language, with the configuration guidance, and none of the diagnostic.
    for (const [locale, guidance] of [
      ['zh-CN', '请联系管理员完成配置'],
      ['en-US', 'Ask an administrator to configure one'],
    ] as const) {
      const listing = buildMaterialTools({
        sessionId: 'session-1',
        listMaterials: (sessionId) => materials.listMaterials(sessionId),
        locale: () => locale,
      }).find((candidate) => candidate.name === 'list_materials')!;
      const wire = JSON.stringify(await listing.execute('list', {} as never));
      expect(wire).toContain('"reasonCode":"service_unavailable"');
      expect(wire).toContain(guidance);
      expect(wire).not.toContain('Parse again');
      expect(wire).not.toMatch(/AliDocMind|ffmpeg|server ASR/i);
    }
  });
});

it('preserves a local duration reason through the real media plan without changing retryability', async () => {
  const { createLocalMediaExtractorProvider } =
    await import('@/lib/document/extractors/local-media');
  const local = createLocalMediaExtractorProvider({
    commands: {
      resolve: async (name) => name,
      run: async () => ({
        stdout: JSON.stringify({ format: { duration: 5401 }, streams: [{ codec_type: 'audio' }] }),
        stderr: '',
      }),
    },
  });
  // Selection availability depends on deployment ASR settings; supply only that check.
  const plan = await planSourceExtraction(
    { bytes: Buffer.from('fixture'), mime: 'video/mp4' },
    'long.mp4',
    {
      mediaProviders: () => [{ ...local, availability: async () => ({ available: true }) }],
    },
  );
  await expect(runSourceExtraction(plan, 'long.mp4')).rejects.toMatchObject({
    reasonCode: 'media_too_long',
    retryable: false,
  });
});

describe('document parsing service unavailable (session chain)', () => {
  const documentService = (
    id: string,
    mimes: string[],
    message = `API key required for PDF provider: ${id}`,
  ): DocumentExtractorProvider => ({
    id: id as never,
    displayName: id,
    version: '1',
    supportedMimeTypes: mimes,
    requiresServiceConfig: getDocumentExtractorManifestEntry(id)?.requiresServiceConfig ?? false,
    capabilities: {
      text: true,
      images: false,
      tables: false,
      formulas: false,
      layout: false,
      ocr: false,
      async: false,
    },
    extract: vi.fn(async () => {
      throw new Error(message);
    }) as never,
  });

  it('names it when every candidate is an unconfigured service', async () => {
    const plan = await planSourceExtraction(
      { bytes: Buffer.from('png'), mime: 'image/png' },
      'board.png',
      {
        providers: () => [
          documentService('mineru', ['image/png']),
          documentService('alidocmind', ['image/png']),
        ],
        configuredProviderIds: () => [],
      },
    );
    await expect(runSourceExtraction(plan, 'board.png')).rejects.toMatchObject({
      reasonCode: 'service_unavailable',
      retryable: false,
    });
  });

  it('does not name it when the local unpdf took a PDF and failed', async () => {
    const plan = await planSourceExtraction(
      { bytes: Buffer.from('%PDF'), mime: 'application/pdf' },
      'broken.pdf',
      {
        providers: () => [
          documentService('mineru', ['application/pdf']),
          documentService('unpdf', ['application/pdf'], 'Invalid PDF structure'),
        ],
        configuredProviderIds: () => [],
      },
    );
    const failure = await runSourceExtraction(plan, 'broken.pdf').catch((error) => error);
    expect(failure.reasonCode).toBeUndefined();
  });

  it('stops at a page-limit refusal: no fallback provider, not retried', async () => {
    const unpdf = vi.fn(async () => ({
      metadata: { pageCount: 1 },
      blocks: [{ id: 'b1', type: 'text', text: 'unpdf text' }],
    }));
    const refusing = {
      ...documentService('mineru', ['application/pdf']),
      extract: vi.fn(async () => {
        throw selfHostedMinerUFailure(
          422,
          JSON.stringify({
            error: {
              code: 'pdf_too_many_pages',
              message: 'PDF has 461 pages, which exceeds the 200-page limit',
            },
          }),
        );
      }) as never,
    };
    const plan = await planSourceExtraction(
      { bytes: Buffer.from('%PDF'), mime: 'application/pdf' },
      'long.pdf',
      {
        providers: () => [
          refusing,
          { ...documentService('unpdf', ['application/pdf']), extract: unpdf as never },
        ],
        configuredProviderIds: () => ['mineru'],
      },
    );
    const failure = await runSourceExtraction(plan, 'long.pdf').catch((error) => error);
    expect(failure).toMatchObject({
      reasonCode: 'too_many_pages',
      reasonValues: { pages: 461, maxPages: 200 },
      retryable: false,
    });
    expect(failure.message).toContain('mineru: MinerU refused the document: too many pages');
    expect(unpdf).not.toHaveBeenCalled();
  });

  it('keeps a MinerU error body out of the failure it stores and reports', async () => {
    const failing = {
      ...documentService('mineru', ['application/pdf']),
      extract: vi.fn(async () => {
        throw selfHostedMinerUFailure(
          500,
          JSON.stringify({ detail: 'config not found at /srv/internal/mineru.yaml' }),
        );
      }) as never,
    };
    const plan = await planSourceExtraction(
      { bytes: Buffer.from('%PDF'), mime: 'application/pdf' },
      'doc.pdf',
      { providers: () => [failing], configuredProviderIds: () => ['mineru'] },
    );
    const failure = await runSourceExtraction(plan, 'doc.pdf').catch((error) => error);
    expect(failure.message).toContain('mineru: MinerU API error (500)');
    expect(failure.message).not.toContain('/srv/internal');
  });

  it('reads whether a candidate is a service from its metadata, not its id', async () => {
    const reasonFor = async (requiresServiceConfig: boolean) => {
      const plan = await planSourceExtraction(
        { bytes: Buffer.from('png'), mime: 'image/png' },
        'board.png',
        {
          providers: () => [
            { ...documentService('another-parser', ['image/png']), requiresServiceConfig },
          ],
          configuredProviderIds: () => [],
        },
      );
      const failure = await runSourceExtraction(plan, 'board.png').catch((error) => error);
      return failure.reasonCode;
    };
    expect(await reasonFor(true)).toBe('service_unavailable');
    expect(await reasonFor(false)).toBeUndefined();
  });
});

it('tells the model a page-limit refusal in the page words, with the stored counts', async () => {
  const zh = await materialModelCopy('zh-CN');
  expect(zh.failure('too_many_pages', 'library', { pages: 461, maxPages: 200 })).toEqual({
    reasonCode: 'too_many_pages',
    reason: '页数过多',
    guidance: '这份 PDF 有 461 页，超过 200 页的解析上限。请拆分后上传，或只上传需要的章节。',
  });
  const en = await materialModelCopy('en-US');
  expect(en.failure('too_many_pages', 'conversation', { maxPages: 200 }).guidance).toBe(
    'This PDF is over the 200-page parsing limit. Split it and upload the parts, or upload only the chapters you need.',
  );
  expect(en.failure('too_many_pages', 'conversation').guidance).not.toMatch(/{{|\d/);
  expect(en.failure('media_too_long').guidance).toContain('90 minutes');
});

describe('the host hooks around an extraction (session chain)', () => {
  let db: PGlite;
  let materials: PgAgentSessionMaterialStore;
  /** The parsing service this deployment pays for. */
  let service: ReturnType<typeof vi.fn>;
  let contexts: unknown[];

  beforeEach(async () => {
    db = new PGlite();
    await db.waitReady;
    await ensureAgentSessionSchema(db);
    await ensureAgentSessionMaterialSchema(db);
    const sessions = new PgAgentSessionStore(db, {
      withTransaction: (body) => db.transaction((tx: Queryable) => body(tx)),
    });
    materials = new PgAgentSessionMaterialStore(db);
    await sessions.createSession({ id: 'session-1', ownerId: 'owner-1', prompt: 'p' });
    await materials.createMaterial('session-1', {
      id: 'mat_source',
      kind: 'source',
      rawAssetId: 'ast_raw',
    });
    await materials.enqueueExtraction('session-1', 'mat_source');
    contexts = [];
    service = vi.fn(async () => ({
      metadata: { pageCount: 1 },
      blocks: [{ id: 'b1', type: 'text', text: 'parsed' }],
      assets: [],
    }));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    resetGenerationRunHooksForTests();
    vi.restoreAllMocks();
    await db.close();
  });

  function host(hooks: Omit<GenerationRunHooks, 'name'> = {}) {
    resetGenerationRunHooksForTests();
    configureGenerationRunHooks({
      name: 'test-host',
      wrapExecution: async (context, execute) => {
        contexts.push(context);
        return execute();
      },
      ...hooks,
    });
  }
  /** The host knows its own error, and says whether trying again helps. */
  const knows = (retryable: boolean): Pick<GenerationRunHooks, 'classifyFailure'> => ({
    classifyFailure: (error) =>
      error instanceof Error && error.message === 'host says no'
        ? { errorCode: 'HOST_REFUSED', retryable }
        : undefined,
  });

  /** The runner's next turn, with the real extraction; `false` when nothing waits. */
  const turn = () =>
    runNextMaterialExtraction(materials, 'worker-1', (claim) =>
      extractClaimedSessionMaterial(claim, {
        services: { document: null },
        configuredProviderIds: () => ['mineru'],
        providers: () => [
          {
            id: 'mineru' as never,
            displayName: 'mineru',
            version: '1',
            supportedMimeTypes: ['application/pdf'],
            requiresServiceConfig: true,
            capabilities: {
              text: true,
              images: false,
              tables: false,
              formulas: false,
              layout: false,
              ocr: false,
              async: false,
            },
            extract: service as never,
          },
        ],
        sessionOwner: async () => 'owner-1',
        resolveSource: async () => ({ bytes: Buffer.from('%PDF'), mime: 'application/pdf' }),
        putText: async () => 'ast_text',
        complete: (input) => materials.completeExtraction(input),
      }),
    );
  const state = async () => (await materials.getMaterial('session-1', 'mat_source'))?.extraction;

  it('runs one extraction as one execution, and says whose it is', async () => {
    host();
    expect(await turn()).toBe(true);
    expect(await state()).toMatchObject({ status: 'done' });
    expect(contexts).toEqual([
      {
        kind: 'material-extraction',
        materialId: 'mat_source',
        origin: 'session',
        ownerId: 'owner-1',
        currentOwnerId: 'current-owner-1',
        attributes: {},
        attempt: 1,
      },
    ]);
    expect(service).toHaveBeenCalledOnce();
    expect(await turn()).toBe(false);
    expect(contexts).toHaveLength(1);
  });

  it('fails a refused extraction without calling the service, until someone tries again', async () => {
    let refuse = true;
    host({
      ...knows(true),
      wrapExecution: async (_context, execute) => {
        if (refuse) throw new Error('host says no');
        return execute();
      },
    });
    await turn();
    expect(await state()).toMatchObject({ status: 'failed', error: 'host says no' });
    expect(await turn()).toBe(false);
    expect(service).not.toHaveBeenCalled();

    refuse = false;
    expect(await materials.enqueueExtraction('session-1', 'mat_source')).toBe(true);
    await turn();
    expect(await state()).toMatchObject({ status: 'done' });
    expect(service).toHaveBeenCalledOnce();
  });

  it('asks the service no more after a failure the host calls final', async () => {
    host(knows(false));
    // Built in, a 503 would be tried again.
    service.mockRejectedValue(new Error('HTTP 503', { cause: new Error('host says no') }) as never);
    await turn();
    expect(await state()).toMatchObject({ status: 'failed' });
    expect(await turn()).toBe(false);
    expect(service).toHaveBeenCalledOnce();
  });

  it('extracts again after a failure the host calls passing, within the budget', async () => {
    host(knows(true));
    service.mockRejectedValue(new Error('host says no') as never);
    await turn();
    expect(await state()).toMatchObject({ status: 'pending', attempts: 1 });
    while (await turn());
    expect(await state()).toMatchObject({ status: 'failed' });
    expect(service).toHaveBeenCalledTimes(3);
    expect(contexts).toMatchObject([{ attempt: 1 }, { attempt: 2 }, { attempt: 3 }]);
  });

  it('keeps the built-in rule for a failure the host does not know', async () => {
    host(knows(false));
    service.mockRejectedValueOnce(new Error('HTTP 503') as never);
    await turn();
    expect(await state()).toMatchObject({ status: 'pending' });
    await turn();
    expect(await state()).toMatchObject({ status: 'done' });
  });
});

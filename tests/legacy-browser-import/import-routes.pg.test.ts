/**
 * The importer against the real app routes and a real PostgreSQL: the
 * persistence endpoint (documents, runtime, assets) and the Runtime's course
 * library, each resolving the owner from the anonymous cookie. The
 * browser side is fake-indexeddb; every request the importer and the app
 * seams send is routed in-process to the route handlers.
 *
 * Runs when `PG_CONTRACT_URL` is set, in a schema of its own.
 */
import 'fake-indexeddb/auto';
import { useStageStore, flushStageSave, hasUnsavedSceneEdit } from '@/lib/store/stage';
import { clearRefusedDrafts } from '@/lib/persistence/refused-drafts';

import { HttpAssetStore, HttpDocumentStore } from '@openmaic/storage';
import { HttpRuntimeStore } from '@openmaic/storage/runtime/http';
import { NextRequest } from 'next/server';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppStage } from '@/lib/document-store/persistence-types';
import type { AppScene } from '@/lib/types/stage';
import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { runLegacyBrowserImport } from '@/lib/legacy-browser-import';
import { freshStageId } from '@/lib/legacy-browser-import/ids';
import { LEDGER_KEY, loadLedger } from '@/lib/legacy-browser-import/ledger';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';

import { startTestEmbeddedRuntime } from '../helpers/embedded-runtime';
import { MemoryStorage, NOW, course, dumpLegacyDatabases, freshBrowser } from './harness';
import { DOCS_COURSE, GEN_IMAGE, NARRATION, TABLES_COURSE, seedLatestBrowser } from './fixtures';

const contractUrl = process.env.PG_CONTRACT_URL;
const TEST_SCHEMA = 'openmaic_legacy_browser_import_test';
const COOKIE_A = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0';
const COOKIE_B = 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0';
const OWNER_A = `anon:${COOKIE_A}`;

describe.skipIf(!contractUrl)('the legacy browser importer against the app routes', () => {
  let admin: Pool;
  let pool: Pool;
  let runtime: Awaited<ReturnType<typeof startTestEmbeddedRuntime>>;
  /** The browser's owner cookie; `undefined` is a browser that holds none. */
  let cookie: string | undefined = COOKIE_A;
  let storage: MemoryStorage;
  /** Called with every routed request before its cookie is read (a test may switch it). */
  let onRequest: (method: string, path: string) => void = () => undefined;
  /** Called with every routed response as it reaches the browser. */
  let onResponse: (path: string, response: Response) => void = () => undefined;
  const realFetch = globalThis.fetch;
  const previousEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    ASSET_S3_BUCKET: process.env.ASSET_S3_BUCKET,
  };

  /** Route an app request to its handler, as the browser would send it with the owner cookie. */
  async function routedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!raw.startsWith('/') && !raw.startsWith('http://localhost')) return realFetch(input, init);
    const url = new URL(raw, 'http://localhost');
    onRequest(init?.method ?? 'GET', url.pathname);
    const response = await dispatch(url, init);
    onResponse(url.pathname, response);
    return response;
  }

  async function dispatch(url: URL, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers);
    if (cookie !== undefined) headers.set('cookie', `anonymous_id=${cookie}`);
    // Same-origin, as a browser request to its own origin is.
    headers.set('origin', 'http://localhost');
    const request = new Request(url, { ...init, headers });
    const path = url.pathname;
    const method = request.method;
    if (path.startsWith('/api/persistence')) {
      const { handlePersistenceRequest } = await import('@/app/api/persistence/[...path]/route');
      return handlePersistenceRequest(request, { poolFactory: () => pool });
    }
    if (path.startsWith('/api/v1/')) {
      const route = await import('@/app/api/v1/[...path]/route');
      return method === 'POST' ? route.POST(request) : route.GET(request);
    }
    if (path === '/api/stages') {
      const route = await import('@/app/api/stages/route');
      return route.GET(request as never);
    }
    if (path === '/api/folders') {
      const route = await import('@/app/api/folders/route');
      return route.GET(request as never);
    }
    if (path === '/api/identity/legacy-import-binding') {
      const route = await import('@/app/api/identity/legacy-import-binding/route');
      return route.POST(request);
    }
    throw new Error(`No route for ${method} ${path}`);
  }

  async function call(path: string, method = 'GET', body?: unknown): Promise<Response> {
    return routedFetch(path, {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
  }

  async function libraryIds(): Promise<string[]> {
    const body = (await (await call('/api/stages')).json()) as { stages: { id: string }[] };
    return body.stages.map((stage) => stage.id).sort();
  }

  async function assetText(id: string): Promise<string> {
    const response = await call(`/api/persistence/assets/${encodeURIComponent(id)}/content`);
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer()).toString();
  }

  async function configureHttpSeams(): Promise<void> {
    const documentConfig = await import('@/lib/document-store/config');
    const runtimeConfig = await import('@/lib/runtime/config');
    const assetConfig = await import('@/lib/media/asset-pool-config');
    documentConfig.resetDocumentStorageForTests();
    runtimeConfig.resetRuntimeStorageForTests();
    assetConfig.resetAssetPoolStorageForTests();
    // What the client bootstrap configures, with requests routed in-process.
    documentConfig.configureDocumentStorage({
      store: new HttpDocumentStore({
        baseUrl: '/api/persistence',
        fetch: routedFetch,
        validateScene: validateAppScene,
        validateStage: validateAppStage,
      }),
    });
    runtimeConfig.configureRuntimeStorage({
      store: new HttpRuntimeStore({ baseUrl: '/api/persistence', fetch: routedFetch }),
      learnerKey: async () => {
        const body = (await (await call('/api/persistence/learner-key')).json()) as {
          learnerKey: string;
        };
        return body.learnerKey;
      },
    });
    assetConfig.configureAssetPoolStorage({
      store: () => new HttpAssetStore({ baseUrl: '/api/persistence', fetch: routedFetch }),
    });
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
    pool = new Pool({ connectionString: contractUrl, options: `-c search_path=${TEST_SCHEMA}` });
    const databaseUrl = `${contractUrl}${contractUrl!.includes('?') ? '&' : '?'}application_name=legacy-browser-import`;
    process.env.DATABASE_URL = databaseUrl;
    process.env.ASSET_S3_BUCKET = '';
    // Prime the provider for this URL so the library and folder routes use
    // this schema's pool too.
    await getServerPersistenceProvider(databaseUrl, () => pool);
    runtime = await startTestEmbeddedRuntime();
  });

  afterAll(async () => {
    await runtime?.close();
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.end();
  });

  beforeEach(async () => {
    await pool.query(
      `DO $$ DECLARE r record; BEGIN
         FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = '${TEST_SCHEMA}' LOOP
           EXECUTE 'TRUNCATE ' || quote_ident(r.tablename) || ' CASCADE';
         END LOOP;
       END $$;`,
    );
    await freshBrowser();
    cookie = COOKIE_A;
    onRequest = () => undefined;
    onResponse = () => undefined;
    storage = new MemoryStorage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('window', Object.assign(new EventTarget(), { localStorage: storage }));
    vi.stubGlobal('fetch', routedFetch);
    await configureHttpSeams();
  });

  afterEach(async () => {
    const { clearAssetPool } = await import('@/lib/media/asset-pool');
    await clearAssetPool();
    vi.unstubAllGlobals();
  });

  it('protects saved sizing from stale aggregate and keepalive writers even when they drop the fields', async () => {
    const sizingWriterHeaders = { 'x-openmaic-slide-sizing': '1' };
    const { createDefaultTextElement } = await import('@/lib/edit/slide-edit-elements');
    const baseUrl = '/api/persistence';
    const old = new HttpDocumentStore<AppScene, AppStage>({ baseUrl, fetch: routedFetch });
    const current = new HttpDocumentStore<AppScene, AppStage>({
      baseUrl,
      fetch: routedFetch,
      headers: () => sizingWriterHeaders,
    });
    const legacy = course('sizing', [{ id: 'slide', order: 1 }]);
    const scene = legacy.scenes[0]!;
    if (scene.type !== 'slide' || scene.content.type !== 'slide') throw new Error('expected slide');
    const text = { ...createDefaultTextElement('free'), height: 182 };
    scene.content.canvas.elements = [text];
    await old.saveDocument(legacy);
    vi.stubEnv('OPENMAIC_REQUIRE_SLIDE_SIZING_WRITER', '1');
    try {
      const saved = await current.loadDocument('sizing');
      expect(saved?.scenes[0].content).toEqual(scene.content);
      const refusal = { status: 409, code: 'SLIDE_SIZING_UPGRADE_REQUIRED' };
      const raw = async () =>
        (await pool.query("SELECT data FROM document_scenes WHERE stage_id='sizing'")).rows;
      const initial = await raw();
      await expect(old.saveDocument({ ...legacy, scenes: [] })).rejects.toMatchObject(refusal);
      expect(await raw()).toEqual(initial);
      const marked = {
        ...text,
        autoHeight: true as const,
        textOverflow: { key: 'v1:' + 'b'.repeat(64), left: 0, top: 0, right: 0, bottom: 0 },
      };
      const updated = {
        ...scene,
        content: { ...scene.content, canvas: { ...scene.content.canvas, elements: [marked] } },
      };
      await current.putScene('sizing', updated, { keepalive: true });
      const authorized = await raw();
      const tall = {
        ...updated,
        content: {
          ...updated.content,
          canvas: { ...updated.content.canvas, elements: [{ ...marked, height: 400 }] },
        },
      };
      await expect(old.saveDocument({ ...legacy, scenes: [tall] })).rejects.toMatchObject(refusal);
      expect(await raw()).toEqual(authorized);
      await expect(old.saveDocument(legacy)).rejects.toMatchObject(refusal);
      await expect(old.putScene('sizing', scene, { keepalive: true })).rejects.toMatchObject(
        refusal,
      );
      await expect(
        old.putScene('sizing', {
          ...updated,
          content: {
            ...updated.content,
            canvas: { ...updated.content.canvas, elements: [{ ...marked, height: 400 }] },
          },
        }),
      ).rejects.toMatchObject(refusal);
      expect((await old.getScene('sizing', 'slide'))?.content).toEqual(updated.content);
      expect(await raw()).toEqual(authorized);
      await old.putStage('sizing', { ...legacy.stage, name: 'Metadata' });
      expect(await raw()).toEqual(authorized);
      await current.saveDocument(legacy);
      const fixed = await raw();
      await expect(old.saveDocument({ ...legacy, scenes: [updated] })).rejects.toMatchObject(
        refusal,
      );
      await expect(old.putScene('sizing', updated, { keepalive: true })).rejects.toMatchObject(
        refusal,
      );
      expect(await raw()).toEqual(fixed);
      expect((await current.getScene('sizing', 'slide'))?.content).toEqual(scene.content);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('imports a browser-only browser: library, media, runtime, chat and folders', async () => {
    await seedLatestBrowser(storage);
    const legacyBefore = await dumpLegacyDatabases();

    const outcome = await runLegacyBrowserImport({ storage, locks: null, now: () => NOW });

    expect(outcome.status).toBe('complete');
    const binding = await pool.query('SELECT owner_id FROM legacy_import_bindings');
    expect(binding.rows).toEqual([{ owner_id: OWNER_A }]);
    expect(await libraryIds()).toEqual([DOCS_COURSE, TABLES_COURSE]);

    const docs = (await (await call(`/api/persistence/documents/${DOCS_COURSE}`)).json()) as {
      scenes: {
        content: { canvas: { elements: { src: string }[] } };
        actions?: { audioId?: string }[];
      }[];
    };
    const srcs = docs.scenes.flatMap((scene) => scene.content.canvas.elements.map((e) => e.src));
    expect(srcs[0]).toMatch(/^ast_/);
    expect(await assetText(srcs[1]!)).toBe(Buffer.from(await GEN_IMAGE.arrayBuffer()).toString());
    expect(srcs[2]).toBe('gen_img_2');
    const audioId = docs.scenes[1]!.actions![0]!.audioId!;
    expect(await assetText(audioId)).toBe(Buffer.from(await NARRATION.arrayBuffer()).toString());

    // Runtime, as the runtime contract serves it to this learner.
    const sessions = (await (
      await call(
        `/api/persistence/runtime/stages/${DOCS_COURSE}/learners/${encodeURIComponent(OWNER_A)}/sessions`,
      )
    ).json()) as { kind: string }[];
    expect(sessions.map((session) => session.kind).sort()).toEqual(['quizAttempt', 'whiteboard']);

    // Folders and membership, as the library lists them.
    const folders = (await (await call('/api/folders')).json()) as {
      folders: { id: string; name: string }[];
    };
    expect(folders.folders.map((folder) => folder.name).sort()).toEqual(['Empty', 'Physics']);
    const listing = (await (await call('/api/stages')).json()) as {
      stages: { id: string; folderId?: string }[];
    };
    const physics = folders.folders.find((folder) => folder.name === 'Physics')!;
    expect(listing.stages.find((stage) => stage.id === TABLES_COURSE)?.folderId).toBe(physics.id);

    expect(await dumpLegacyDatabases()).toEqual(legacyBefore);

    // Nothing twice, even with the ledger gone.
    const assetCount = async () =>
      Number((await pool.query('SELECT count(*)::int AS n FROM asset_entries')).rows[0].n);
    const before = await assetCount();
    storage.removeItem(LEDGER_KEY);
    expect((await runLegacyBrowserImport({ storage, locks: null, now: () => NOW })).status).toBe(
      'complete',
    );
    expect(await libraryIds()).toEqual([DOCS_COURSE, TABLES_COURSE]);
    expect(await assetCount()).toBe(before);
  });

  it('imports under a fresh id when another owner holds the course id', async () => {
    cookie = COOKIE_B;
    expect(
      (
        await call(
          `/api/persistence/documents/${DOCS_COURSE}`,
          'PUT',
          course(DOCS_COURSE, [{ id: 'theirs', order: 0 }]),
        )
      ).status,
    ).toBeLessThan(300);
    cookie = COOKIE_A;
    await seedLatestBrowser(storage);

    const outcome = await runLegacyBrowserImport({ storage, locks: null, now: () => NOW });

    expect(outcome.status).toBe('complete');
    const fresh = freshStageId(DOCS_COURSE, loadLedger(storage)!.browserId);
    expect(await libraryIds()).toEqual([fresh, TABLES_COURSE].sort());
    cookie = COOKIE_B;
    const theirs = (await (await call(`/api/persistence/documents/${DOCS_COURSE}`)).json()) as {
      scenes: { id: string }[];
    };
    expect(theirs.scenes.map((scene) => scene.id)).toEqual(['theirs']);
  });

  it('leaves a course this owner deleted on the server deleted', async () => {
    expect(
      (
        await call(
          `/api/persistence/documents/${DOCS_COURSE}`,
          'PUT',
          course(DOCS_COURSE, [{ id: 'mine', order: 0 }]),
        )
      ).status,
    ).toBeLessThan(300);
    expect((await call(`/api/persistence/documents/${DOCS_COURSE}`, 'DELETE')).status).toBeLessThan(
      300,
    );
    await seedLatestBrowser(storage);

    const outcome = await runLegacyBrowserImport({ storage, locks: null, now: () => NOW });

    expect(outcome.ledger?.courses[DOCS_COURSE]).toMatchObject({
      status: 'skipped',
      reason: 'deleted on the server',
    });
    expect(await libraryIds()).toEqual([TABLES_COURSE]);
  });

  it('imports nothing for a second owner of the same browser', async () => {
    await seedLatestBrowser(storage);
    // Owner A's run binds the browser, then stops on its first course write.
    let failed = false;
    onRequest = (method, path) => {
      if (!failed && method === 'PUT' && path.startsWith('/api/persistence/documents/')) {
        failed = true;
        throw new TypeError('Failed to fetch');
      }
    };
    await runLegacyBrowserImport({ storage, locks: null, now: () => NOW });
    onRequest = () => undefined;

    cookie = COOKIE_B;
    const other = await runLegacyBrowserImport({
      storage,
      locks: null,
      now: () => NOW + 7 * 86_400_000,
    });

    expect(other.status).toBe('claimed-by-another-owner');
    expect(await libraryIds()).toEqual([]);
  });

  it('refuses the writes of a run whose cookie switches after it bound', async () => {
    await seedLatestBrowser(storage);
    // Another tab signs in as an unrelated owner right before the first
    // course is written: the server resolves B for that write.
    onRequest = (method, path) => {
      if (method === 'PUT' && path.startsWith('/api/persistence/documents/')) cookie = COOKIE_B;
    };

    const outcome = await runLegacyBrowserImport({ storage, locks: null, now: () => NOW });

    expect(outcome.status).toBe('stopped');
    onRequest = () => undefined;
    expect(await libraryIds()).toEqual([]);
    cookie = COOKIE_A;
    expect(await libraryIds()).toEqual([]);
  });

  it('keeps an existing server course and fills in its media only', async () => {
    const synced = course(DOCS_COURSE, [{ id: 'docs-scene-2', order: 0, imageRef: 'gen_img_1' }]);
    synced.stage.name = 'Kept';
    expect(
      (await call(`/api/persistence/documents/${DOCS_COURSE}`, 'PUT', synced)).status,
    ).toBeLessThan(300);
    await seedLatestBrowser(storage);

    await runLegacyBrowserImport({ storage, locks: null, now: () => NOW });

    const after = (await (await call(`/api/persistence/documents/${DOCS_COURSE}`)).json()) as {
      stage: { name: string };
      scenes: { content: { canvas: { elements: { src: string }[] } } }[];
    };
    expect(after.stage.name).toBe('Kept');
    const src = after.scenes[0]!.content.canvas.elements[0]!.src;
    expect(await assetText(src)).toBe(Buffer.from(await GEN_IMAGE.arrayBuffer()).toString());
  });

  // ---- a first visit: the browser holds no owner cookie yet ------------------

  /** A response reaching the browser: it keeps the owner cookie the response sets. */
  function arrive(response: Response): void {
    const match = /^anonymous_id=([^;]+);/.exec(response.headers.get('set-cookie') ?? '');
    if (match) cookie = match[1];
  }

  /** The browser loading a page: the document request, through the proxy. */
  async function loadPage(path = '/'): Promise<void> {
    const { proxy } = await import('@/proxy');
    const response = await proxy(
      new NextRequest(`http://localhost${path}`, {
        headers: {
          accept: 'text/html',
          'sec-fetch-dest': 'document',
          'sec-fetch-mode': 'navigate',
          ...(cookie === undefined ? {} : { cookie: `anonymous_id=${cookie}` }),
        },
      }),
    );
    arrive(response);
  }

  async function bindingOwners(): Promise<string[]> {
    const rows = await pool.query('SELECT owner_id FROM legacy_import_bindings');
    return rows.rows.map((row: { owner_id: string }) => row.owner_id);
  }

  async function courseOwners(): Promise<string[]> {
    const rows = await pool.query('SELECT DISTINCT owner_id FROM stage_meta ORDER BY 1');
    return rows.rows.map((row: { owner_id: string }) => row.owner_id);
  }

  it('imports under the one owner the page established, in whatever order the first answers arrive', async () => {
    await seedLatestBrowser(storage);
    cookie = undefined;
    await loadPage();

    // The page's first requests go out together. The first one's answer is
    // held until after the importer has bound the browser, and only then
    // reaches the browser.
    const [slow, fast] = await Promise.all([
      call('/api/stages'),
      call('/api/persistence/learner-key'),
    ]);
    arrive(fast);
    let held: Response | undefined = slow;
    onResponse = (path, response) => {
      arrive(response);
      if (held && path === '/api/identity/legacy-import-binding') {
        arrive(held);
        held = undefined;
      }
    };

    const outcome = await runLegacyBrowserImport({ storage, locks: null, now: () => NOW });

    expect(held).toBeUndefined();
    expect(outcome.status).toBe('complete');
    expect(cookie).toBeDefined();
    const owner = `anon:${cookie}`;
    expect(await bindingOwners()).toEqual([owner]);
    expect(await courseOwners()).toEqual([owner]);
    expect(await libraryIds()).toEqual([DOCS_COURSE, TABLES_COURSE]);
  });

  it('binds no owner the binding request itself minted, and imports once the owner is established', async () => {
    await seedLatestBrowser(storage);
    // No page response set a cookie (the first request is the importer's).
    cookie = undefined;
    onResponse = (_path, response) => arrive(response);

    const first = await runLegacyBrowserImport({ storage, locks: null, now: () => NOW });

    expect(first.status).toBe('pending');
    expect(first.ledger?.completedAt).toBeUndefined();
    expect(await bindingOwners()).toEqual([]);
    // The refusal still carried the minted cookie: the browser presents it now.
    expect(cookie).toBeDefined();

    const later = await runLegacyBrowserImport({
      storage,
      locks: null,
      now: () => NOW + 86_400_000,
    });

    expect(later.status).toBe('complete');
    expect(await bindingOwners()).toEqual([`anon:${cookie}`]);
    expect(await courseOwners()).toEqual([`anon:${cookie}`]);
  });
  it.each(['0', '1'])('keeps alternate PUT owner responses with barrier %s', async (mode) => {
    const store = new HttpDocumentStore<AppScene, AppStage>({
      baseUrl: '/api/persistence',
      fetch: routedFetch,
    });
    const doc = course('alternate', [{ id: 's', order: 1 }]);
    await store.saveDocument(doc);
    const { PUT, PATCH } = await import('@/app/api/stages/[id]/route');
    const request = (id: string, who?: string, cap?: string, rename = false) => {
      const req = new NextRequest('http://localhost/api/stages/' + id, {
        method: rename ? 'PATCH' : 'PUT',
        headers: {
          origin: 'http://localhost',
          'Content-Type': 'application/json',
          ...(who ? { cookie: 'anonymous_id=' + who } : {}),
          ...(cap ? { 'x-openmaic-slide-sizing': cap } : {}),
        },
        body: JSON.stringify(
          rename ? { name: 'Renamed' } : { ...doc, stage: { ...doc.stage, id, name: 'Changed' } },
        ),
      });
      return (rename ? PATCH : PUT)(req, { params: Promise.resolve({ id }) });
    };
    const raw = async () =>
      (await pool.query("SELECT data FROM document_stages WHERE id='alternate'")).rows;
    const initial = await raw();
    vi.stubEnv('OPENMAIC_REQUIRE_SLIDE_SIZING_WRITER', mode);
    try {
      for (const [id, who] of [
        ['missing', COOKIE_A],
        ['alternate', COOKIE_B],
        ['alternate', undefined],
      ] as const) {
        expect((await request(id, who)).status).toBe(404);
        expect(await raw()).toEqual(initial);
      }
      expect((await request('alternate', COOKIE_A)).status).toBe(mode === '1' ? 409 : 200);
      if (mode === '1') expect(await raw()).toEqual(initial);
      expect((await request('alternate', COOKIE_A, '1')).status).toBe(200);
      expect((await request('alternate', COOKIE_A, undefined, true)).status).toBe(200);
      expect((await store.loadDocument('alternate'))?.stage.name).toBe('Renamed');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each([null, '0.2.0'])('exercises a raw pre-current root stamp %s', async (version) => {
    const { DSL_VERSION } = await import('@openmaic/dsl');
    const { putSceneBringingCurrent } = await import('@/lib/server/agent-runtime/document-writes');
    const { getOwnerScopedDocumentStore } =
      await import('@/lib/server/agent-runtime/owner-scoped-documents');
    const id = 'oldFrame';
    const baseUrl = '/api/persistence';
    const old = new HttpDocumentStore<AppScene, AppStage>({ baseUrl, fetch: routedFetch });
    const current = new HttpDocumentStore<AppScene, AppStage>({
      baseUrl,
      fetch: routedFetch,
      headers: () => ({ 'x-openmaic-slide-sizing': '1' }),
    });
    const doc = course(id, [
      { id: 's', order: 1 },
      { id: 'sibling', order: 2 },
    ]);
    await old.saveDocument(doc);
    await pool.query(
      "UPDATE document_stages SET data=(data-'dslVersion') || $2::jsonb WHERE id=$1",
      [id, JSON.stringify(version ? { dslVersion: version } : {})],
    );
    const raw = async () =>
      (
        await pool.query(
          'SELECT d.data AS stage,s.data AS scene FROM document_stages d JOIN document_scenes s ON s.stage_id=d.id WHERE d.id=$1 ORDER BY s.id',
          [id],
        )
      ).rows[0];
    const before = await raw();
    expect(before.stage.dslVersion).toBe(version ?? undefined);
    const loaded = await old.loadDocument(id);
    expect(loaded?.dslVersion).toBe(DSL_VERSION);
    expect(await raw()).toEqual(before);
    const edit = { ...doc.scenes[0]!, title: 'Edited' };
    vi.stubEnv('OPENMAIC_REQUIRE_SLIDE_SIZING_WRITER', '1');
    try {
      const refusal = { status: 409, code: 'SLIDE_SIZING_UPGRADE_REQUIRED' };
      await expect(old.putScene(id, edit)).rejects.toMatchObject(refusal);
      await expect(old.saveDocument({ ...doc, scenes: [edit] })).rejects.toMatchObject(refusal);
      expect(await raw()).toEqual(before);
      const { resetDocumentStorageForTests, configureDocumentStorage } =
        await import('@/lib/document-store/config');
      const { saveStageDataIncremental } = await import('@/lib/utils/stage-storage');
      const { stageDeletionEpoch } = await import('@/lib/utils/deleted-stages');
      resetDocumentStorageForTests();
      configureDocumentStorage({ store: current });
      const requests: string[] = [];
      onRequest = (method, path) => {
        if (method === 'PUT') requests.push(path);
      };
      await saveStageDataIncremental(
        id,
        [{ kind: 'scene', sceneId: 's' }],
        {
          stage: doc.stage,
          scenes: [edit, { ...doc.scenes[1]!, title: 'stale' }],
          currentSceneId: 's',
          chats: [],
        },
        stageDeletionEpoch(id),
      );
      expect(requests).toEqual([
        '/api/persistence/documents/' + id + '/scenes/s',
        '/api/persistence/documents/' + id,
      ]);
      expect((await raw()).stage.dslVersion).toBe(DSL_VERSION);
      const reopened = await old.loadDocument(id);
      expect(reopened?.scenes[0]?.title).toBe('Edited');
      expect(reopened?.scenes[1]?.title).toBe(doc.scenes[1]?.title);
      expect(reopened?.scenes[1]?.content).toEqual(doc.scenes[1]?.content);
      await expect(old.putScene(id, edit)).rejects.toMatchObject(refusal);
      // Also exercise the server's independent typed recovery on raw records.
      await pool.query('UPDATE document_stages SET data=$2::jsonb WHERE id=$1', [
        id,
        JSON.stringify(before.stage),
      ]);
      const server = await getOwnerScopedDocumentStore(OWNER_A);
      await putSceneBringingCurrent(server, id, { ...edit, title: 'Server edit' });
      expect((await raw()).stage.dslVersion).toBe(DSL_VERSION);
      expect((await current.getScene(id, 's'))?.title).toBe('Server edit');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('persists chat and reading position across course changes after rejecting a mixed save', async () => {
    const client = new HttpDocumentStore<AppScene, AppStage>({
      baseUrl: '/api/persistence',
      fetch: routedFetch,
    });
    const id = 'mixedFrame';
    const doc = course(id, [
      { id: 'one', order: 1 },
      { id: 'two', order: 2 },
    ]);
    await client.saveDocument(doc);
    await client.saveDocument(course('otherFrame', [{ id: 'other', order: 1 }]));
    const puts: string[] = [];
    onRequest = (method, path) => {
      if (method === 'PUT' && path.includes('/documents/')) puts.push(path);
    };
    vi.stubEnv('OPENMAIC_REQUIRE_SLIDE_SIZING_WRITER', '1');
    const state = useStageStore.getState();
    const chat = {
      id: 'chat-1',
      type: 'qa' as const,
      title: 'First',
      status: 'idle' as const,
      messages: [],
      config: { agentIds: [] },
      toolCalls: [],
      pendingToolCalls: [],
      createdAt: 1,
      updatedAt: 1,
    };
    try {
      await state.loadFromStorage(id);
      state.updateScene('one', { title: 'Blocked' });
      state.setChats([chat]);
      state.setCurrentSceneId('two');
      await expect(flushStageSave()).rejects.toMatchObject({
        code: 'SLIDE_SIZING_UPGRADE_REQUIRED',
      });
      expect(hasUnsavedSceneEdit(id, 'one')).toBe(true);
      const { loadStageData } = await import('@/lib/utils/stage-storage');
      expect(await loadStageData(id)).toMatchObject({
        currentSceneId: 'two',
        chats: [{ title: 'First' }],
      });
      state.setChats([{ ...chat, title: 'Latest', updatedAt: 2 }]);
      state.setCurrentSceneId('one');
      await state.loadFromStorage('otherFrame');
      await state.loadFromStorage(id);
      expect(useStageStore.getState()).toMatchObject({
        currentSceneId: 'one',
        chats: [{ title: 'Latest' }],
      });
      expect((await client.getScene(id, 'one'))?.title).toBe(doc.scenes[0]?.title);
      expect(puts).toEqual(['/api/persistence/documents/' + id + '/scenes/one']);
    } finally {
      state.clearStore();
      clearRefusedDrafts();
      vi.unstubAllEnvs();
    }
  });
});

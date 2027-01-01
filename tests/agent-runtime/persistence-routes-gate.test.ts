import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import { createFakeDocumentStore } from './_fake-document-store';
import { makeDocument, makeSlideScene } from './_stage-fixtures';

/**
 * Two gates tell what a server can serve, and the persistence-touching routes
 * must use the first:
 *
 *   - `persistence` (`isServerPersistenceConfigured()`, a DATABASE_URL): the
 *     course routes (`/api/stages/**`, `/api/stage-meta/**`).
 *     They need the database and nothing else, so they serve with the agent
 *     runtime on OR off.
 *   - `runtime` (`isAgentRuntimeConfigured()`, the flag AND a DATABASE_URL):
 *     agent features. The Runtime gates its own (`/api/v1/sessions/**`,
 *     `/api/v1/skills/**`); see the `sessions` and `skills` suites in `tests/kernel`.
 *
 * The library may not answer a 500 from a store that cannot connect: without a
 * DATABASE_URL it answers a clean 404. This suite drives the REAL
 * feature-flag predicates from the environment (no feature-flags mock) across
 * the four environment states:
 *
 *   - flag off, no DATABASE_URL  -> the course routes 404 (the browser-storage default)
 *   - flag on,  no DATABASE_URL  -> the course routes 404 (NOT 500)
 *   - flag off, DATABASE_URL set -> the course routes serve
 *   - flag on,  DATABASE_URL set -> the course routes serve
 *
 * The store seams are mocked (same facades as the per-route suites), so the
 * "serves" rows are exercised hermetically. A course route put back behind
 * the runtime gate fails the third row. `GET /api/agent/runtime` reports both.
 */
const ENV_KEYS = ['OPENMAIC_AGENT_RUNTIME_ENABLED', 'DATABASE_URL'] as const;

const STAGE_ID = 'stage-1';

const mocks = vi.hoisted(() => ({
  resolveRequestOwnerId: vi.fn(),
  fakeStore: null as ReturnType<typeof createFakeDocumentStore> | null,
  queryPool: {
    query: vi.fn(),
    connect: vi.fn(),
  },
  assetStore: {
    put: vi.fn(),
    remove: vi.fn(),
  },
}));

vi.mock('@/lib/server/identity/resolve', async () =>
  (await import('../helpers/owner-resolution-mock')).ownerResolveModule(
    mocks.resolveRequestOwnerId,
  ),
);
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({
    documentStore: mocks.fakeStore!.store,
    pool: mocks.queryPool,
    assetStore: mocks.assetStore,
    withTransaction: async (body: (queryable: unknown) => Promise<unknown>) =>
      body(mocks.queryPool),
  }),
}));
// The stage routes obtain their store through the owner-scoped seam (which
// needs a live PG pool); the gate test only exercises env-state gating, so
// hand it the same fake store the provider mock serves.
vi.mock('@/lib/server/agent-runtime/owner-scoped-documents', () => ({
  getOwnerScopedDocumentStore: async () => mocks.fakeStore!.store,
}));
import { GET as getIssues } from '@/app/api/stages/[id]/issues/route';
import { GET as getRoster } from '@/app/api/stages/[id]/roster/route';
import { GET as getStageMeta } from '@/app/api/stage-meta/[stageId]/route';
import { POST as postPublish } from '@/app/api/stages/[id]/publish/route';
import { POST as postUnpublish } from '@/app/api/stages/[id]/unpublish/route';
import { GET as getAgentRuntime } from '@/app/api/agent/runtime/route';

interface RouteCase {
  name: string;
  /** Which gate the route must sit behind (see the file header). */
  gate: 'persistence' | 'runtime';
  call: () => Promise<Response>;
  /** The status the route must return when the runtime is configured. */
  happyStatus: number;
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const stageMetaParams = (stageId: string) => ({ params: Promise.resolve({ stageId }) });

const ROUTES: RouteCase[] = [
  {
    name: 'GET /api/stages/[id]/issues',
    gate: 'persistence',
    call: () =>
      getIssues(
        new NextRequest(`http://localhost/api/stages/${STAGE_ID}/issues`),
        params(STAGE_ID),
      ),
    happyStatus: 200,
  },
  {
    name: 'GET /api/stages/[id]/roster',
    gate: 'persistence',
    call: () =>
      getRoster(
        new NextRequest(`http://localhost/api/stages/${STAGE_ID}/roster`),
        params(STAGE_ID),
      ),
    happyStatus: 200,
  },
  {
    name: 'GET /api/stage-meta/[stageId]',
    gate: 'persistence',
    call: () =>
      getStageMeta(
        new NextRequest(`http://localhost/api/stage-meta/${STAGE_ID}`),
        stageMetaParams(STAGE_ID),
      ),
    happyStatus: 200,
  },
  {
    name: 'POST /api/stages/[id]/publish',
    gate: 'persistence',
    call: () =>
      postPublish(
        new NextRequest(`http://localhost/api/stages/${STAGE_ID}/publish`, { method: 'POST' }),
        params(STAGE_ID),
      ),
    happyStatus: 200,
  },
  {
    name: 'POST /api/stages/[id]/unpublish',
    gate: 'persistence',
    call: () =>
      postUnpublish(
        new NextRequest(`http://localhost/api/stages/${STAGE_ID}/unpublish`, { method: 'POST' }),
        params(STAGE_ID),
      ),
    happyStatus: 200,
  },
];

interface EnvState {
  label: string;
  runtimeFlag: string | undefined;
  databaseUrl: string | undefined;
  /** Whether each gate is open (routes serve) or closed (routes answer 404). */
  open: Record<RouteCase['gate'], boolean>;
}

const STATES: EnvState[] = [
  {
    label: 'flag off, no DATABASE_URL',
    runtimeFlag: undefined,
    databaseUrl: undefined,
    open: { persistence: false, runtime: false },
  },
  {
    label: 'flag on, no DATABASE_URL',
    runtimeFlag: 'true',
    databaseUrl: undefined,
    open: { persistence: false, runtime: false },
  },
  {
    label: 'flag off, DATABASE_URL present',
    runtimeFlag: undefined,
    databaseUrl: 'postgres://persistence',
    open: { persistence: true, runtime: false },
  },
  {
    label: 'flag on, DATABASE_URL present',
    runtimeFlag: 'true',
    databaseUrl: 'postgres://runtime',
    open: { persistence: true, runtime: true },
  },
];

for (const state of STATES) {
  describe(`persistence / agent runtime gates — ${state.label}`, () => {
    const originals = new Map<string, string | undefined>();

    beforeEach(() => {
      for (const key of ENV_KEYS) {
        originals.set(key, process.env[key]);
        delete process.env[key];
      }
      if (state.runtimeFlag !== undefined)
        process.env.OPENMAIC_AGENT_RUNTIME_ENABLED = state.runtimeFlag;
      if (state.databaseUrl !== undefined) process.env.DATABASE_URL = state.databaseUrl;

      vi.clearAllMocks();
      mocks.resolveRequestOwnerId.mockReturnValue('owner-1');
      mocks.fakeStore = createFakeDocumentStore();
      mocks.fakeStore.docs.set(
        STAGE_ID,
        makeDocument(STAGE_ID, 'Course', [makeSlideScene('scene-1', STAGE_ID, 1)]),
      );

      // Stage-meta surfaces read/write `stage_meta` through the server
      // provider's pool. The stage belongs to the same owner the owner seam
      // resolves (`owner-1`), so the access join answers an owned, live course.
      mocks.queryPool.connect.mockImplementation(async () => ({
        query: mocks.queryPool.query,
        release: vi.fn(),
      }));
      mocks.assetStore.put.mockResolvedValue('asset-1');
      mocks.assetStore.remove.mockResolvedValue(undefined);
      mocks.queryPool.query.mockImplementation(async (text: string) => {
        if (text.includes('UPDATE stage_meta')) {
          return { rows: [{ stage_id: STAGE_ID }] };
        }
        return {
          rows: [
            {
              meta_owner_id: 'owner-1',
              meta_is_public: false,
              meta_published_at: null,
              meta_generation_complete: false,
              meta_deleted_at: null,
              document_name: 'Course',
            },
          ],
        };
      });
    });

    afterEach(() => {
      for (const key of ENV_KEYS) {
        const original = originals.get(key);
        if (original === undefined) delete process.env[key];
        else process.env[key] = original;
      }
      originals.clear();
    });

    it.each(ROUTES.map((route) => [route.name, route] as const))('%s', async (_name, route) => {
      const response = await route.call();
      if (state.open[route.gate]) {
        expect(response.status).toBe(route.happyStatus);
      } else {
        // The 404 must come from the gate, before any owner/store work —
        // and it must be a 404, never the 500 a store without a connection
        // would have produced.
        expect(response.status).toBe(404);
      }
    });

    it('GET /api/agent/runtime reports both gates', async () => {
      const response = await getAgentRuntime();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        enabled: state.open.runtime,
        persistence: state.open.persistence,
      });
    });
  });
}

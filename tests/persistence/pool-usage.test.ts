import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The owner's pool usage broken down by what holds it, over PGlite: the real
 * stores write the entries, the course references and the material roots, and
 * the breakdown and its route read them back. Only owner resolution and the
 * runtime gate are stubbed.
 */
const mocks = vi.hoisted(() => ({
  runtimeConfigured: true,
  ownerId: 'user:alice',
}));

vi.mock('@/lib/config/feature-flags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/config/feature-flags')>()),
  isAgentRuntimeConfigured: () => mocks.runtimeConfigured,
}));
vi.mock('@/lib/server/identity/resolve', async () => {
  const actual = (await import('../helpers/owner-resolution-mock')).ownerResolveModule(
    () => mocks.ownerId,
  );
  return {
    resolveRequestOwner: (req: NextRequest) => actual.resolveRequestOwner(req),
  };
});

import { GET as storageRoute } from '@/app/api/materials/storage/route';
import { ownerPoolUsage } from '@/lib/persistence/pool-usage';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import { deleteCourse } from '@/lib/server/courses/commands';
import {
  withOwnerDocuments,
  type OwnerScopedDocumentStore,
} from '@/lib/server/agent-runtime/owner-scoped-documents';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

import { ACCOUNT, OTHER, bootLibraryHarness, seedPoolSource } from './_material-library-scenarios';
import { PGlitePool } from './_pglite-pool';

const ALICE: OwnerPrincipal = {
  ownerId: ACCOUNT,
  kind: 'user',
  roles: new Set(),
  assurance: 'verified',
};
const CAROL: OwnerPrincipal = { ...ALICE, ownerId: OTHER };
const NOW = 1_800_000_000_000;

function imageScene(stageId: string, index: number, assetIds: string[]) {
  return {
    id: `scene-${index}`,
    stageId,
    order: index,
    title: `Scene ${index}`,
    type: 'slide',
    createdAt: NOW,
    updatedAt: NOW,
    content: {
      type: 'slide',
      canvas: {
        id: `canvas-${stageId}-${index}`,
        viewportSize: 1000,
        viewportRatio: 16 / 9,
        theme: {
          backgroundColor: '#ffffff',
          themeColors: ['#2563eb'],
          fontColor: '#111827',
          fontName: 'Inter',
        },
        elements: assetIds.map((src, at) => ({
          id: `${stageId}-${index}-${at}`,
          type: 'image',
          src,
          left: at * 110,
          top: 0,
          width: 100,
          height: 100,
        })),
      },
    },
  };
}

function courseDocument(name: string, assetIds: string[]) {
  const stageId = `stage-${randomUUID()}`;
  return {
    stageId,
    document: {
      stage: { id: stageId, name, createdAt: NOW, updatedAt: NOW },
      scenes: assetIds.length === 0 ? [] : [imageScene(stageId, 0, assetIds)],
      outline: {
        outlines: [],
        requirement: name,
        generationComplete: false,
        createdAt: NOW,
        updatedAt: NOW,
      },
    },
  };
}

async function saveCourse(principal: OwnerPrincipal, name: string, assetIds: string[]) {
  const { stageId, document } = courseDocument(name, assetIds);
  await withOwnerDocuments(principal, (documents) =>
    documents.saveDocument(document as Parameters<OwnerScopedDocumentStore['saveDocument']>[0]),
  );
  return stageId;
}

describe('pool usage breakdown', () => {
  let db: PGlite | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    mocks.runtimeConfigured = true;
    mocks.ownerId = ACCOUNT;
    await db?.close();
  });

  async function boot() {
    db = await PGlite.create();
    vi.stubEnv('ASSET_S3_BUCKET', '');
    const databaseUrl = `postgres://pool-usage-${randomUUID()}`;
    vi.stubEnv('DATABASE_URL', databaseUrl);
    return bootLibraryHarness(new PGlitePool(db), databaseUrl);
  }

  /** A pool source of `size` bytes, stored the way the upload route stores one. */
  async function seedMaterial(h: Awaited<ReturnType<typeof boot>>, size: number) {
    await seedPoolSource(h, `src-${randomUUID()}`, Buffer.alloc(size, 1), 'application/pdf');
  }

  it('splits the pool total into courses, materials and the rest, for the requesting owner only', async () => {
    const h = await boot();
    const alice = assetPrincipalForOwner(ACCOUNT);
    const carol = assetPrincipalForOwner(OTHER);
    const put = (principal: { key: string }, size: number) =>
      h.provider.assetStore.put(
        principal,
        new Blob([Buffer.alloc(size, 7)], { type: 'image/png' }),
      );

    const a = await put(alice, 10);
    const b = await put(alice, 6);
    const c = await put(alice, 4);
    const course1 = await saveCourse(ALICE, 'Insulin', [a, b]);
    const course2 = await saveCourse(ALICE, 'Mechanics', [a]);
    await saveCourse(ALICE, 'Grammar', [c]);
    const pending = await put(alice, 5); // Allocated, named by no document yet.
    await seedMaterial(h, 1000);
    // Another owner's course and bytes: the same request must not see them.
    await saveCourse(CAROL, 'Carol private course', [await put(carol, 500)]);
    // Rows that point from another owner's course and material at this
    // owner's bytes. The write paths do not produce them; the breakdown must
    // still answer with the owner's own rows only, not with the other name.
    await h.pool.query(
      `INSERT INTO document_asset_refs (stage_id, scope, scene_id, asset_id)
       VALUES ($1, 'scene', 'scene-0', $2)`,
      [await saveCourse(CAROL, 'Carol pointing course', []), a],
    );
    await h.pool.query(
      `INSERT INTO owner_material (id, owner_id, kind, bytes, oss_key, status, created_at)
       VALUES ('carol-material', $1, 'source', 1, '', 'ready', $2)`,
      [OTHER, NOW],
    );
    await h.pool.query(
      `INSERT INTO asset_root_refs (root_kind, root_id, asset_id)
       VALUES ('material', 'carol-material', $1)`,
      [pending],
    );

    const usage = await ownerPoolUsage(h.pool as never, ACCOUNT, alice.key);

    expect(usage.usedBytes).toBe(1025);
    // A shared asset is part of each course that names it.
    expect(usage.courses).toEqual([
      { courseId: course1, name: 'Insulin', bytes: 16, mediaCount: 2 },
      { courseId: course2, name: 'Mechanics', bytes: 10, mediaCount: 1 },
      expect.objectContaining({ name: 'Grammar', bytes: 4, mediaCount: 1 }),
    ]);
    expect(usage.materials).toEqual({ count: 1, bytes: 1000 });
    // What no course or material holds: the unplaced allocation.
    expect(usage.otherBytes).toBe(5);

    expect(usage.courses.map((course) => course.name)).not.toContain('Carol pointing course');
    expect(usage.materials).toEqual({ count: 1, bytes: 1000 });
    expect(usage.otherBytes).toBe(5);

    const carols = await ownerPoolUsage(h.pool as never, OTHER, carol.key);
    expect(carols.courses.map((course) => course.name)).toEqual(['Carol private course']);
    expect(carols.usedBytes).toBe(500);
  });

  it('returns a course bytes once the course is deleted, and keeps a shared asset for the course that still names it', async () => {
    const h = await boot();
    const alice = assetPrincipalForOwner(ACCOUNT);
    const put = (size: number) =>
      h.provider.assetStore.put(alice, new Blob([Buffer.alloc(size, 7)], { type: 'image/png' }));

    const a = await put(10);
    const b = await put(6);
    const course1 = await saveCourse(ALICE, 'Insulin', [a, b]);
    await saveCourse(ALICE, 'Mechanics', [a]);

    await deleteCourse(ALICE, course1);

    const usage = await ownerPoolUsage(h.pool as never, ACCOUNT, alice.key);
    expect(usage.usedBytes).toBe(10);
    expect(usage.courses).toEqual([
      expect.objectContaining({ name: 'Mechanics', bytes: 10, mediaCount: 1 }),
    ]);
    expect(usage.materials).toEqual({ count: 0, bytes: 0 });
    expect(usage.otherBytes).toBe(0);
  });

  it('answers the breakdown of the request owner with the quota, and 404 without the agent runtime', async () => {
    const h = await boot();
    vi.stubEnv('ASSET_QUOTA_BYTES', String(20 * 1024 ** 3));
    await saveCourse(ALICE, 'Insulin', [
      await h.provider.assetStore.put(
        assetPrincipalForOwner(ACCOUNT),
        new Blob([Buffer.alloc(10, 7)], { type: 'image/png' }),
      ),
    ]);
    await saveCourse(CAROL, 'Carol private course', [
      await h.provider.assetStore.put(
        assetPrincipalForOwner(OTHER),
        new Blob([Buffer.alloc(500, 7)], { type: 'image/png' }),
      ),
    ]);

    const request = () => new NextRequest('http://localhost/api/materials/storage');

    const response = await storageRoute(request());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      quotaBytes: 20 * 1024 ** 3,
      usedBytes: 10,
      courses: [{ name: 'Insulin', bytes: 10, mediaCount: 1 }],
      materials: { count: 0, bytes: 0 },
      otherBytes: 0,
    });

    mocks.ownerId = OTHER;
    const carols = await (await storageRoute(request())).json();
    expect(carols.courses.map((course: { name: string }) => course.name)).toEqual([
      'Carol private course',
    ]);
    expect(carols.usedBytes).toBe(500);

    mocks.runtimeConfigured = false;
    expect((await storageRoute(request())).status).toBe(404);
  });
});

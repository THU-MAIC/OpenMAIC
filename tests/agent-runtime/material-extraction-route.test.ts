/**
 * POST /api/materials/[id]/extraction — Retry of a failed extraction (or the
 * first start of a deferred one): starts it for the owner's own source only.
 * A course upload that is under way or finished is refused; a library source
 * says that nothing was queued.
 */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveRequestOwnerId: vi.fn(),
  ensureOwnerMaterialExtraction: vi.fn(),
  getOwnerMaterial: vi.fn(),
  wake: vi.fn(),
}));

vi.mock('@/lib/config/feature-flags', () => ({
  isServerPersistenceConfigured: () => true,
}));
vi.mock('@/lib/server/identity/resolve', async () =>
  (await import('../helpers/owner-resolution-mock')).ownerResolveModule(
    mocks.resolveRequestOwnerId,
  ),
);
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: {}, withTransaction: vi.fn() }),
}));
vi.mock('@/lib/persistence/owner-material-extraction', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/persistence/owner-material-extraction')>()),
  ensureOwnerMaterialExtraction: mocks.ensureOwnerMaterialExtraction,
}));
vi.mock('@/lib/persistence/owner-materials', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/persistence/owner-materials')>()),
  getOwnerMaterial: mocks.getOwnerMaterial,
}));
vi.mock('@/lib/server/materials/extractor-wake', () => ({
  wakeOwnerMaterialExtractor: mocks.wake,
}));

import { POST } from '@/app/api/materials/[id]/extraction/route';

const ID = 'mat_00000000000000000000000000';

function record(extraction: Record<string, unknown>, assetId: string | null = 'pool-original') {
  return {
    id: ID,
    ownerId: 'owner-1',
    kind: 'source',
    derivedFrom: null,
    mime: 'application/pdf',
    bytes: 1,
    originalName: 'a.pdf',
    ossKey: assetId ? '' : 'k',
    assetId,
    sha256: 's',
    status: 'ready',
    extraction,
    createdAt: 0,
    deletedAt: null,
  };
}

const call = () =>
  POST(new NextRequest(`http://localhost/api/materials/${ID}/extraction`, { method: 'POST' }), {
    params: Promise.resolve({ id: ID }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveRequestOwnerId.mockReturnValue('owner-1');
});

describe('POST /api/materials/[id]/extraction', () => {
  it.each([
    ['a course upload', record({ status: 'pending', origin: 'home' }), 'pending'],
    ['a library source', record({ status: 'pending' }), 'pending'],
    ['an upload in the earlier format', record({ status: 'extracting' }, null), 'running'],
  ])('starts %s again and wakes the extractor', async (_name, material, status) => {
    mocks.ensureOwnerMaterialExtraction.mockResolvedValue({ status, queued: true });
    mocks.getOwnerMaterial.mockResolvedValue(material);
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status,
      queued: true,
      material: { materialId: ID, extraction: { status: 'extracting' } },
    });
    expect(mocks.ensureOwnerMaterialExtraction).toHaveBeenCalledWith(
      expect.any(Function),
      'owner-1',
      ID,
      { fence: 'request' },
    );
    expect(mocks.wake).toHaveBeenCalled();
  });

  it.each([
    record({ status: 'done', origin: 'home' }),
    record({ status: 'ready', resultKey: 'private' }, null),
  ])('refuses a course upload that is finished', async (material) => {
    mocks.ensureOwnerMaterialExtraction.mockResolvedValue({ status: 'done', queued: false });
    mocks.getOwnerMaterial.mockResolvedValue(material);
    const response = await call();
    expect(response.status).toBe(409);
    expect(JSON.stringify(await response.json())).toContain('extraction is ready');
    expect(mocks.wake).not.toHaveBeenCalled();
  });

  it('says a library source was not queued', async () => {
    mocks.ensureOwnerMaterialExtraction.mockResolvedValue({ status: 'done', queued: false });
    mocks.getOwnerMaterial.mockResolvedValue(record({ status: 'done' }));
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'done', queued: false });
    expect(mocks.wake).not.toHaveBeenCalled();
  });

  it('answers a plain 404 for an id the owner does not have', async () => {
    mocks.ensureOwnerMaterialExtraction.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
  });
});

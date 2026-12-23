import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import type { AgentSessionMaterial } from '@openmaic/storage';

const mocks = vi.hoisted(() => ({
  runtimeConfigured: true,
  resolveRequestOwnerId: vi.fn(),
  resolveOwnedSession: vi.fn(),
  getSessionMaterial: vi.fn(),
  getLinkedOwnerMaterial: vi.fn(),
  touchOwnerMaterial: vi.fn(),
}));

vi.mock('@/lib/config/feature-flags', () => ({
  isAgentRuntimeConfigured: () => mocks.runtimeConfigured,
  isServerPersistenceConfigured: () => true,
}));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: {} }),
}));
vi.mock('@/lib/persistence/owner-materials', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/persistence/owner-materials')>()),
  touchOwnerMaterial: mocks.touchOwnerMaterial,
}));
vi.mock('@/lib/server/identity/resolve', async () =>
  (await import('../helpers/owner-resolution-mock')).ownerResolveModule(
    mocks.resolveRequestOwnerId,
  ),
);
vi.mock('@/lib/server/agent-runtime/session-materials', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/server/agent-runtime/session-materials')>();
  return {
    ...actual,
    resolveOwnedSession: mocks.resolveOwnedSession,
    getSessionMaterial: mocks.getSessionMaterial,
    getSessionMaterialQueryable: async () => ({}),
  };
});
// What the session's links reach (covered over PGlite in
// material-library-routes.test.ts); nothing here.
vi.mock('@/lib/persistence/session-material-links', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/persistence/session-material-links')>()),
  getLinkedOwnerMaterial: mocks.getLinkedOwnerMaterial,
}));

import { GET } from '@/app/api/materials/[id]/route';

const SESSION_ID = 'session-1';
const MATERIAL_ID = 'mat_00000000000000000000000000';

function material(overrides: Partial<AgentSessionMaterial> = {}): AgentSessionMaterial {
  return {
    id: MATERIAL_ID,
    sessionId: SESSION_ID,
    kind: 'web',
    title: 'Example',
    sourceUrl: 'https://example.com/doc',
    textAssetId: 'asset-1',
    rawAssetId: null,
    textChars: 42,
    derivedFrom: null,
    extraction: { status: 'done', attempts: 0 },
    createdAt: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function call(id = MATERIAL_ID) {
  const req = new NextRequest(`http://localhost/api/materials/${id}?sessionId=${SESSION_ID}`);
  return GET(req, { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.runtimeConfigured = true;
  mocks.resolveRequestOwnerId.mockReturnValue('owner-1');
  mocks.resolveOwnedSession.mockResolvedValue({ id: SESSION_ID, ownerId: 'owner-1' });
  mocks.getSessionMaterial.mockResolvedValue(material());
  mocks.getLinkedOwnerMaterial.mockResolvedValue(null);
});

describe('GET /api/materials/[id]', () => {
  it("returns one owned session's material as a public view", async () => {
    const response = await call();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      material: {
        materialId: MATERIAL_ID,
        kind: 'web',
        title: 'Example',
        sourceUrl: 'https://example.com/doc',
        textChars: 42,
        extraction: { status: 'done', attempts: 0 },
        createdAt: '2025-01-01T00:00:00.000Z',
      },
    });
    expect(mocks.getSessionMaterial).toHaveBeenCalledWith(SESSION_ID, MATERIAL_ID);
  });

  it("reads the owner's own upload with its extraction when no session is named", async () => {
    mocks.runtimeConfigured = false;
    mocks.touchOwnerMaterial.mockResolvedValue({
      id: MATERIAL_ID,
      ownerId: 'owner-1',
      kind: 'source',
      derivedFrom: null,
      mime: 'application/pdf',
      bytes: 10,
      originalName: 'notes.pdf',
      ossKey: 'materials/owner-1/x',
      sha256: 'sha',
      status: 'ready',
      extraction: { status: 'failed', error: 'no text', identityKey: 'internal' },
      createdAt: 1_700_000_000_000,
      deletedAt: null,
    });
    const req = new NextRequest(`http://localhost/api/materials/${MATERIAL_ID}`);
    const response = await GET(req, { params: Promise.resolve({ id: MATERIAL_ID }) });
    expect(response.status).toBe(200);
    expect((await response.json()).material).toMatchObject({
      materialId: MATERIAL_ID,
      mediaKind: 'document',
      // Fixed text: what a parser or a service answered stays in the server's log.
      extraction: { status: 'failed', error: 'The file could not be processed' },
    });
    expect(mocks.touchOwnerMaterial).toHaveBeenCalledWith({}, 'owner-1', MATERIAL_ID);
    expect(mocks.getSessionMaterial).not.toHaveBeenCalled();

    mocks.touchOwnerMaterial.mockResolvedValue(null);
    const missing = await GET(new NextRequest(`http://localhost/api/materials/${MATERIAL_ID}`), {
      params: Promise.resolve({ id: MATERIAL_ID }),
    });
    expect(missing.status).toBe(404);
  });

  it('rejects an empty sessionId instead of reading the library', async () => {
    const response = await GET(
      new NextRequest(`http://localhost/api/materials/${MATERIAL_ID}?sessionId=`),
      { params: Promise.resolve({ id: MATERIAL_ID }) },
    );
    expect(response.status).toBe(400);
    expect(mocks.touchOwnerMaterial).not.toHaveBeenCalled();
  });

  it('answers 404 for a foreign or missing session (no existence oracle)', async () => {
    mocks.resolveOwnedSession.mockResolvedValue(null);
    const response = await call();
    expect(response.status).toBe(404);
    expect(mocks.getSessionMaterial).not.toHaveBeenCalled();
  });

  it('answers 404 for a missing or foreign material', async () => {
    mocks.getSessionMaterial.mockResolvedValue(null);
    const response = await call();
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Not found');
  });

  it('rides the owner cookie on the 404', async () => {
    mocks.resolveRequestOwnerId.mockImplementationOnce((_req, responseHeaders: Headers) => {
      responseHeaders.set('Set-Cookie', 'anonymous_id=anon-2; Path=/');
      return 'anon:anon-2';
    });
    mocks.getSessionMaterial.mockResolvedValue(null);
    const response = await call();
    expect(response.status).toBe(404);
    expect(response.headers.get('set-cookie')).toContain('anonymous_id=anon-2');
  });

  it('answers 404 when the agent runtime is not configured', async () => {
    mocks.runtimeConfigured = false;
    expect((await call()).status).toBe(404);
  });
});

it('removes legacy failed diagnostics from HTTP without changing model projections', async () => {
  const record = material({
    extraction: { status: 'failed', attempts: 3, error: 'PRIVATE_UPSTREAM_BODY' },
  });
  mocks.getSessionMaterial.mockResolvedValue(record);
  const response = await call();
  const body = await response.json();
  expect(body.material.extraction).toEqual({ status: 'failed', attempts: 3 });
  expect(JSON.stringify(body)).not.toContain('PRIVATE_UPSTREAM_BODY');
  const { publicMaterialView } = await import('@/lib/server/agent-runtime/session-materials');
  expect(publicMaterialView(record).extraction).toEqual(record.extraction);
});

it.each(['pending', 'running', 'done'] as const)(
  'removes legacy diagnostics from HTTP whatever the status (%s), keeping the other extraction metadata',
  async (status) => {
    // A retryable failure goes back to pending with its error kept until the retry is claimed.
    const record = material({
      extraction: {
        status,
        attempts: 1,
        error: 'PRIVATE_UPSTREAM_BODY',
        stats: { chars: 42, pages: 1, imageCount: 0 },
        extractorVersion: 'v1',
      },
    });
    mocks.getSessionMaterial.mockResolvedValue(record);
    const body = await (await call()).json();
    expect(body.material.extraction).toEqual({
      status,
      attempts: 1,
      stats: { chars: 42, pages: 1, imageCount: 0 },
      extractorVersion: 'v1',
    });
    expect(JSON.stringify(body)).not.toContain('PRIVATE_UPSTREAM_BODY');
    const { publicMaterialView } = await import('@/lib/server/agent-runtime/session-materials');
    expect(publicMaterialView(record).extraction).toEqual(record.extraction);
  },
);

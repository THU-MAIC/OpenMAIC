import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import { DocumentNotFoundError, DocumentVersionError } from '@openmaic/storage';

import { createFakeDocumentStore } from './_fake-document-store';
import { FIXED_NOW, makeDocument, makeSlideScene } from './_stage-fixtures';

const mocks = vi.hoisted(() => ({
  persistenceConfigured: true,
  resolveRequestOwnerId: vi.fn(),
  fakeStore: null as ReturnType<typeof createFakeDocumentStore> | null,
  storeOwner: vi.fn(),
}));

vi.mock('@/lib/config/feature-flags', () => ({
  isServerPersistenceConfigured: () => mocks.persistenceConfigured,
}));
vi.mock('@/lib/server/identity/resolve', async () =>
  (await import('../helpers/owner-resolution-mock')).ownerResolveModule(
    mocks.resolveRequestOwnerId,
  ),
);
vi.mock('@/lib/server/agent-runtime/owner-scoped-documents', () => ({
  ownsWritableStage: async () => true,
  getOwnerScopedDocumentStore: async (owner: unknown) => {
    mocks.storeOwner(owner);
    return mocks.fakeStore!.store;
  },
  withOwnerDocuments: async (owner: unknown, body: (documents: unknown) => unknown) => {
    mocks.storeOwner(owner);
    return body(mocks.fakeStore!.store);
  },
}));

import { DELETE, GET, PATCH, PUT } from '@/app/api/stages/[id]/route';

const STAGE_ID = 'stage-1';

/** NextRequest's own init type, so `signal: null` (DOM RequestInit) is not required. */
type NextInit = ConstructorParameters<typeof NextRequest>[1];

function call(handler: unknown, init: NextInit = {}, id = STAGE_ID) {
  const req = new NextRequest(`http://localhost/api/stages/${id}`, init);
  return (
    handler as (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
  )(req, { params: Promise.resolve({ id }) });
}

function jsonInit(method: string, body: unknown): NextInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.persistenceConfigured = true;
  mocks.resolveRequestOwnerId.mockReturnValue('owner-1');
  mocks.fakeStore = createFakeDocumentStore();
  mocks.fakeStore.docs.set(
    STAGE_ID,
    makeDocument(STAGE_ID, 'Original Name', [
      makeSlideScene('scene-1', STAGE_ID, 1),
      makeSlideScene('scene-2', STAGE_ID, 2),
    ]),
  );
});

describe('GET /api/stages/[id]', () => {
  it('returns the whole document', async () => {
    const response = await call(GET);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.stage).toMatchObject({ id: STAGE_ID, name: 'Original Name' });
    expect(body.scenes.map((scene: { id: string }) => scene.id)).toEqual(['scene-1', 'scene-2']);
  });

  it('answers 404 for a missing stage', async () => {
    const response = await call(GET, {}, 'stage-absent');
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Not found');
  });

  it('answers 404 when server persistence is not configured', async () => {
    mocks.persistenceConfigured = false;
    expect((await call(GET)).status).toBe(404);
  });
});

describe('PATCH /api/stages/[id]', () => {
  it('renames an owned course and returns the new name', async () => {
    const response = await call(PATCH, jsonInit('PATCH', { name: '  New Name  ' }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, name: 'New Name' });

    // The name alone is written: a whole-document save could drop a page that
    // another writer added meanwhile.
    expect(mocks.fakeStore!.renameCalls).toEqual([{ stageId: STAGE_ID, name: 'New Name' }]);
    expect(mocks.fakeStore!.saveCalls).toHaveLength(0);
  });

  it.each([
    [
      'non-JSON body',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'text/plain' },
        body: 'nope',
      } as NextInit,
    ],
    ['non-string name', jsonInit('PATCH', { name: 42 })],
    ['empty name', jsonInit('PATCH', { name: '   ' })],
    ['missing name', jsonInit('PATCH', {})],
  ])('rejects %s with 400', async (_label, init) => {
    const response = await call(PATCH, init);
    expect(response.status).toBe(400);
    expect(mocks.fakeStore!.renameCalls).toHaveLength(0);
  });

  it('rejects a name over the 120-char cap', async () => {
    const response = await call(PATCH, jsonInit('PATCH', { name: 'x'.repeat(121) }));
    expect(response.status).toBe(400);
  });

  it('accepts a name at exactly the 120-char cap', async () => {
    const response = await call(PATCH, jsonInit('PATCH', { name: 'x'.repeat(120) }));
    expect(response.status).toBe(200);
  });

  it('answers 404 for a missing or foreign stage (no existence oracle)', async () => {
    const response = await call(PATCH, jsonInit('PATCH', { name: 'X' }), 'stage-absent');
    expect(response.status).toBe(404);
    expect(mocks.fakeStore!.renameCalls).toHaveLength(0);
  });

  it('answers 404 when the write is refused by the owner scope', async () => {
    mocks.fakeStore!.failNextSaveWith(
      new DocumentNotFoundError(STAGE_ID, 'belongs to another scope'),
    );
    const response = await call(PATCH, jsonInit('PATCH', { name: 'X' }));
    expect(response.status).toBe(404);
  });

  it('answers 400 with the store message when the new name is invalid', async () => {
    mocks.fakeStore!.failNextSaveWith(new Error('@openmaic/storage: invalid stage: /name: x'));
    const response = await call(PATCH, jsonInit('PATCH', { name: 'X' }));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.errorCode).toBe('INVALID_REQUEST');
    expect(body.details).toContain('@openmaic/storage: invalid stage');
  });

  it('answers 400 for a future-version document', async () => {
    mocks.fakeStore!.failNextSaveWith(
      new DocumentVersionError(STAGE_ID, 'future', '99.0.0', 'written at DSL version 99.0.0'),
    );
    const response = await call(PATCH, jsonInit('PATCH', { name: 'X' }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ errorCode: 'INVALID_REQUEST' });
  });

  it('answers 500 when the store throws unexpectedly', async () => {
    mocks.fakeStore!.failNextSaveWith(new Error('connection reset'));
    const response = await call(PATCH, jsonInit('PATCH', { name: 'X' }));
    expect(response.status).toBe(500);
  });
});

describe('PUT /api/stages/[id]', () => {
  it.each(['0', '1'])(
    'retains authentication failures before compatibility checks (%s)',
    async (mode) => {
      const identity = await import('@/lib/server/identity/resolve');
      const resolve = vi
        .spyOn(identity, 'resolveRequestOwner')
        .mockResolvedValueOnce({ ok: false, status: 401, code: 'INVALID_CREDENTIAL' });
      vi.stubEnv('OPENMAIC_REQUIRE_SLIDE_SIZING_WRITER', mode);
      try {
        expect((await call(PUT, jsonInit('PUT', makeDocument(STAGE_ID, 'Denied')))).status).toBe(
          401,
        );
        expect(mocks.storeOwner).not.toHaveBeenCalled();
        expect(mocks.fakeStore!.saveCalls).toHaveLength(0);
      } finally {
        resolve.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );
  it('requires a compatible writer before replacing an existing document in strict mode', async () => {
    vi.stubEnv('OPENMAIC_REQUIRE_SLIDE_SIZING_WRITER', '1');
    try {
      const init = jsonInit('PUT', makeDocument(STAGE_ID, 'Saved'));
      expect((await call(PUT, init)).status).toBe(409);
      expect(mocks.fakeStore!.saveCalls).toHaveLength(0);
      expect(
        (await call(PUT, { ...init, headers: { 'x-openmaic-slide-sizing': '1' } })).status,
      ).toBe(200);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('saves a whole document and bumps updatedAt server-side', async () => {
    const document = makeDocument(STAGE_ID, 'Edited', [
      makeSlideScene('scene-1', STAGE_ID, 1),
      makeSlideScene('scene-2', STAGE_ID, 2),
    ]);
    const response = await call(PUT, jsonInit('PUT', document));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });

    expect(mocks.fakeStore!.saveCalls).toHaveLength(1);
    const saved = mocks.fakeStore!.saveCalls[0]!;
    expect(saved.stage.name).toBe('Edited');
    expect(saved.stage.updatedAt).toBeGreaterThan(FIXED_NOW);
    expect(saved.scenes.map((scene) => scene.id)).toEqual(['scene-1', 'scene-2']);
  });

  it('rejects a body whose stage id does not match the path', async () => {
    const document = makeDocument('stage-other', 'Other');
    const response = await call(PUT, jsonInit('PUT', document));
    expect(response.status).toBe(400);
    expect(mocks.fakeStore!.saveCalls).toHaveLength(0);
  });

  it.each([
    ['non-object', 42],
    ['missing stage', { scenes: [] }],
    ['missing scenes', { stage: { id: STAGE_ID } }],
    ['non-string stage id', { stage: { id: 7 }, scenes: [] }],
  ])('rejects %s with 400', async (_label, body) => {
    const response = await call(PUT, jsonInit('PUT', body));
    expect(response.status).toBe(400);
    expect(mocks.fakeStore!.saveCalls).toHaveLength(0);
  });

  it('answers 404 for a missing or foreign stage', async () => {
    const document = makeDocument('stage-absent', 'X');
    const response = await call(PUT, jsonInit('PUT', document), 'stage-absent');
    expect(response.status).toBe(404);
  });

  it('answers 404 when the owner scope refuses the write', async () => {
    mocks.fakeStore!.failNextSaveWith(
      new DocumentNotFoundError(STAGE_ID, 'belongs to another scope'),
    );
    const response = await call(PUT, jsonInit('PUT', makeDocument(STAGE_ID, 'X')));
    expect(response.status).toBe(404);
  });

  it('answers 400 when the document fails store validation', async () => {
    mocks.fakeStore!.failNextSaveWith(new Error('@openmaic/storage: invalid scene: /id'));
    const response = await call(PUT, jsonInit('PUT', makeDocument(STAGE_ID, 'X')));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ errorCode: 'INVALID_REQUEST' });
  });

  it('rides the owner cookie on success', async () => {
    mocks.resolveRequestOwnerId.mockImplementationOnce((_req, responseHeaders: Headers) => {
      responseHeaders.set('Set-Cookie', 'anonymous_id=anon-2; Path=/');
      return 'anon:anon-2';
    });
    const response = await call(PUT, jsonInit('PUT', makeDocument(STAGE_ID, 'X')));
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toContain('anonymous_id=anon-2');
  });
});

describe('DELETE /api/stages/[id]', () => {
  it('removes the course and answers ok', async () => {
    const response = await call(DELETE);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(mocks.fakeStore!.docs.has(STAGE_ID)).toBe(false);
  });

  it('answers 404 for a missing or foreign stage (no existence oracle)', async () => {
    const response = await call(DELETE, {}, 'stage-absent');
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Not found');
  });
});

describe('store owner binding', () => {
  it.each([
    ['PATCH', () => call(PATCH, jsonInit('PATCH', { name: 'X' }))],
    ['PUT', () => call(PUT, jsonInit('PUT', mocks.fakeStore!.docs.get(STAGE_ID)))],
    ['DELETE', () => call(DELETE, { method: 'DELETE' })],
  ])('%s writes as the request principal, not as a background write', async (_name, run) => {
    await run();
    expect(mocks.storeOwner).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'owner-1' }));
  });

  it('GET reads by owner id', async () => {
    await call(GET);
    expect(mocks.storeOwner).toHaveBeenCalledWith('owner-1');
  });
});

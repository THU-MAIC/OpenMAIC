/**
 * Real PostgreSQL integration test for `POST /api/stages/[id]/copy`.
 *
 * Exercises the unmocked storage provider, owner-bound document store,
 * `resolveStageAccess`, `storeGeneratedAsset`, `resolveOwnedAsset`, and
 * `AssetCollector` against a real PostgreSQL schema: copies a published course
 * containing slide media, speech audio, and a video manifest entry, deletes
 * the original course, runs asset reclamation, and verifies that every media
 * reference in the copy still resolves to an asset owned by the copier.
 */
import type { PPTImageElement, SlideContent } from '@openmaic/dsl';
import { AssetCollector } from '@openmaic/storage/asset/collector';
import {
  nodePostgresTransaction,
  type ConnectableQueryable,
} from '@openmaic/storage/server/reference';
import { NextRequest } from 'next/server';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { resolveConfiguredAssetByteStore } from '@/lib/persistence/asset-byte-store';
import { createOwnerBoundDocumentStore } from '@/lib/persistence/owner-bound-document-store';
import {
  assetPrincipalForOwner,
  assetReferencePrincipalsForOwner,
} from '@/lib/persistence/owner-assets';
import { resolveOwnedAsset } from '@/lib/persistence/resolve-server-asset';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { STAGE_META_OWNERSHIP } from '@/lib/persistence/stage-meta-ownership';
import { saveCompletedClassroom } from '@/lib/server/classroom-persistence';
import { storeGeneratedAsset } from '@/lib/server/store-generated-asset';
import type { SpeechAction } from '@/lib/types/action';

import { FIXED_NOW, makeSlideScene } from './_stage-fixtures';

const mocks = vi.hoisted(() => ({
  resolveRequestOwnerId: vi.fn(),
}));

vi.mock('@/lib/server/identity/resolve', async () =>
  (await import('../helpers/owner-resolution-mock')).ownerResolveModule(
    mocks.resolveRequestOwnerId,
  ),
);

import { POST, _resetCopyLimitsForTesting } from '@/app/api/stages/[id]/copy/route';

const contractUrl = process.env.PG_CONTRACT_URL;
if (process.env.STORAGE_PG_CONTRACT_REQUIRED === '1' && !contractUrl) {
  throw new Error(
    'stage copy route pg test: STORAGE_PG_CONTRACT_REQUIRED=1 requires PG_CONTRACT_URL; ' +
      'refusing to skip the PostgreSQL suite',
  );
}

const TEST_SCHEMA = 'openmaic_stage_copy_route_test';
const CREATOR = 'user:creator';
const COPIER = 'user:copier';

describe.skipIf(!contractUrl)('POST /api/stages/[id]/copy on real PostgreSQL', () => {
  let admin: Pool;
  let pool: Pool;
  let databaseUrl: string;
  const previousEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    ASSET_S3_BUCKET: process.env.ASSET_S3_BUCKET,
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
    pool = new Pool({
      connectionString: contractUrl,
      options: `-c search_path=${TEST_SCHEMA}`,
    });
    databaseUrl = `${contractUrl}${contractUrl!.includes('?') ? '&' : '?'}application_name=stage-copy-route-pg`;
    process.env.DATABASE_URL = databaseUrl;
    process.env.ASSET_S3_BUCKET = '';
    await getServerPersistenceProvider(databaseUrl, () => pool);
  });

  beforeEach(async () => {
    _resetCopyLimitsForTesting();
    mocks.resolveRequestOwnerId.mockReturnValue(COPIER);
    await pool.query(
      'TRUNCATE asset_root_refs, document_asset_refs, document_asset_withdrawals, asset_entries, asset_blob_stages, asset_blobs, ' +
        'stage_meta, document_stages CASCADE',
    );
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.end();
  });

  function storeFor(ownerId: string) {
    return createOwnerBoundDocumentStore({
      pool,
      ownerId,
      validateScene: validateAppScene,
      validateStage: validateAppStage,
    });
  }

  it('copies slide media, speech audio, and video manifest independently so the copy survives original deletion and reclaim', async () => {
    const sourceStageId = 'stage-pg-copy-source';
    const imageBytes = Buffer.from('slide-image-bytes-pg-test');
    const audioBytes = Buffer.from('speech-audio-bytes-pg-test');
    const videoBytes = Buffer.from('video-manifest-bytes-pg-test');

    const storedImage = await storeGeneratedAsset({
      ownerId: CREATOR,
      stageId: sourceStageId,
      bytes: imageBytes,
      mimeType: 'image/png',
      kind: 'image',
    });
    const storedAudio = await storeGeneratedAsset({
      ownerId: CREATOR,
      stageId: sourceStageId,
      bytes: audioBytes,
      mimeType: 'audio/mpeg',
      kind: 'audio',
    });
    const storedVideo = await storeGeneratedAsset({
      ownerId: CREATOR,
      stageId: sourceStageId,
      bytes: videoBytes,
      mimeType: 'video/mp4',
      kind: 'video',
    });
    expect(storedImage.status).toBe('stored');
    expect(storedAudio.status).toBe('stored');
    expect(storedVideo.status).toBe('stored');
    if (
      storedImage.status !== 'stored' ||
      storedAudio.status !== 'stored' ||
      storedVideo.status !== 'stored'
    ) {
      throw new Error('Expected source assets to store');
    }

    const scene = makeSlideScene('scene-pg-1', sourceStageId, 1, 'Physics Intro');
    const imageEl: PPTImageElement = {
      id: 'el-pg-img-1',
      type: 'image',
      src: storedImage.assetId,
      width: 200,
      height: 150,
      left: 10,
      top: 10,
      fixedRatio: true,
      rotate: 0,
    };
    (scene.content as SlideContent).canvas.elements.push(imageEl);
    const speech: SpeechAction = {
      id: 'act-pg-speech-1',
      type: 'speech',
      text: 'Welcome to wave mechanics.',
      audioId: storedAudio.assetId,
    };
    scene.actions = [speech];

    await saveCompletedClassroom(CREATOR, {
      stage: {
        id: sourceStageId,
        name: 'Wave Mechanics',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        videoManifest: {
          [storedVideo.assetId]: {
            type: 'video',
            prompt: 'Wave animation',
            aspectRatio: '16:9',
          },
        },
      },
      scenes: [scene],
      outlines: [
        {
          id: 'scene-pg-1',
          type: 'slide',
          title: 'Physics Intro',
          order: 1,
          description: 'Intro',
          keyPoints: [],
        },
      ],
    });

    // Publish the source course so the copier (another owner) can read and copy it.
    await pool.query(
      'UPDATE stage_meta SET is_public = true, published_at = $2 WHERE stage_id = $1',
      [sourceStageId, FIXED_NOW],
    );

    // Copy through the real route handler as COPIER.
    const req = new NextRequest(`http://localhost/api/stages/${sourceStageId}/copy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        'x-user-locale': 'en-US',
      },
    });
    const res = await POST(req, { params: Promise.resolve({ id: sourceStageId }) });
    expect(res.status).toBe(200);
    const { id: copiedStageId } = (await res.json()) as { id: string };
    expect(copiedStageId).not.toBe(sourceStageId);

    // Load the copied course from COPIER's real document store.
    const copiedDoc = await storeFor(COPIER).loadDocument(copiedStageId);
    expect(copiedDoc).not.toBeNull();
    const copiedScene = copiedDoc!.scenes[0]!;
    const copiedImageId = (
      (copiedScene.content as SlideContent).canvas.elements[0] as PPTImageElement
    ).src;
    const copiedAudioId = (copiedScene.actions![0] as SpeechAction).audioId!;
    const copiedVideoKeys = Object.keys(copiedDoc!.stage.videoManifest ?? {});
    expect(copiedVideoKeys).toHaveLength(1);
    const copiedVideoId = copiedVideoKeys[0]!;

    expect(copiedImageId).not.toBe(storedImage.assetId);
    expect(copiedAudioId).not.toBe(storedAudio.assetId);
    expect(copiedVideoId).not.toBe(storedVideo.assetId);

    // Delete the original course and run the real AssetCollector reclaim passes.
    await storeFor(CREATOR).deleteDocument(sourceStageId);

    const queryable = pool as unknown as ConnectableQueryable;
    const byteStore = await resolveConfiguredAssetByteStore(queryable);
    let clockMs = Date.now() + 60_000;
    const collector = new AssetCollector(queryable, byteStore, {
      withTransaction: nodePostgresTransaction(queryable),
      graceMs: 0,
      now: () => new Date(clockMs),
      documentReferences: true,
      assetReferencePrincipals: assetReferencePrincipalsForOwner,
      documentOwnership: STAGE_META_OWNERSHIP,
    });

    // Pass 1 reclaims the creator's unreferenced asset entries; pass 2 reclaims any unreferenced blobs.
    const pass1 = await collector.collectPass();
    expect(pass1.entriesCollected).toBe(3);
    clockMs += 60_000;
    await collector.collectPass();

    // Creator's original assets are gone after deletion + reclaim.
    for (const originalAssetId of [storedImage.assetId, storedAudio.assetId, storedVideo.assetId]) {
      const originalRes = await resolveOwnedAsset(originalAssetId, CREATOR, databaseUrl, undefined);
      expect(originalRes.status).toBe('missing');
    }

    // Every reference in the copy still resolves to a live asset owned by COPIER with original bytes.
    const expectedAssets = [
      { id: copiedImageId, bytes: imageBytes, mimeType: 'image/png' },
      { id: copiedAudioId, bytes: audioBytes, mimeType: 'audio/mpeg' },
      { id: copiedVideoId, bytes: videoBytes, mimeType: 'video/mp4' },
    ];
    const copierPrincipalKey = assetPrincipalForOwner(COPIER).key;
    for (const expected of expectedAssets) {
      const resolved = await resolveOwnedAsset(expected.id, COPIER, databaseUrl, undefined);
      expect(resolved).toEqual({
        status: 'resolved',
        buffer: expected.bytes,
        mimeType: expected.mimeType,
      });

      const entryRow = await pool.query<{
        principal: string;
        committed_at: Date | null;
        unreferenced_at: Date | null;
      }>('SELECT principal, committed_at, unreferenced_at FROM asset_entries WHERE id = $1', [
        expected.id,
      ]);
      expect(entryRow.rows).toHaveLength(1);
      expect(entryRow.rows[0]!.principal).toBe(copierPrincipalKey);
      expect(entryRow.rows[0]!.committed_at).not.toBeNull();
      expect(entryRow.rows[0]!.unreferenced_at).toBeNull();
    }
  });
});

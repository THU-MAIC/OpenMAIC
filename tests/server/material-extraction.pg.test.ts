/**
 * On PostgreSQL: a run that reads materials extracted before uploads shared
 * the asset pool's format, whose stored result may only link to its images,
 * and the clean-up of uploads never completed and of deleted originals.
 */
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureOwnerMaterialSchema } from '@/lib/persistence/owner-materials';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import * as providerResultFetch from '@/lib/server/provider-result-fetch';
import { defaultRunStepServices } from '@/lib/server/generation/run/services';
import { STEP_DEADLINES_MS } from '@/lib/server/generation/run/deadline';
import {
  materialExtractionResultPrefix,
  setMaterialByteStoreForTests,
  type MaterialByteInput,
  type MaterialByteStore,
} from '@/lib/server/materials/bytes';
import { sweepUnusedOwnerMaterialsNow } from '@/lib/server/materials/cleanup';

import {
  finalizeOwnerMaterial,
  getOwnerMaterial,
  registerOwnerMaterial,
} from '../persistence/_owner-materials';

const contractUrl = process.env.PG_CONTRACT_URL;
const TEST_SCHEMA = 'openmaic_material_extraction_test';
const OWNER = 'anon:6f1d2c3b-4a5e-4f6a-8b7c-9d0e1f2a3b4c';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const UNTIL = { timeout: 20_000, interval: 25 };

class MemoryByteStore implements MaterialByteStore {
  readonly objects = new Map<string, Buffer>();
  async put(key: string, body: MaterialByteInput): Promise<void> {
    this.objects.set(key, Buffer.from(body as Uint8Array));
  }
  async get(key: string): Promise<Buffer> {
    const value = this.objects.get(key);
    if (!value) throw Object.assign(new Error(`no object ${key}`), { code: 'ENOENT' });
    return value;
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
  async deletePrefix(prefix: string): Promise<void> {
    for (const key of [...this.objects.keys()])
      if (key.startsWith(prefix)) this.objects.delete(key);
  }
}

const LINK = (name: string) => `https://files.example.com/media/${name}`;

describe.skipIf(!contractUrl)('older material results and the clean-up on PostgreSQL', () => {
  let admin: Pool;
  let pool: Pool;
  let bytes: MemoryByteStore;
  const previousDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
    pool = new Pool({ connectionString: contractUrl, options: `-c search_path=${TEST_SCHEMA}` });
    const databaseUrl = `${contractUrl}${contractUrl!.includes('?') ? '&' : '?'}application_name=material-extraction`;
    process.env.DATABASE_URL = databaseUrl;
    await getServerPersistenceProvider(databaseUrl, () => pool);
    await ensureOwnerMaterialSchema(pool);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE owner_material');
    bytes = new MemoryByteStore();
    setMaterialByteStoreForTests(bytes);
  });

  afterAll(async () => {
    setMaterialByteStoreForTests(null);
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await admin.end();
  });

  /** An upload as it was stored before the asset pool: its bytes at `oss_key`. */
  async function upload(name: string, createdAt = Date.now()) {
    const id = `mat_${crypto.randomUUID().replace(/-/g, '').slice(0, 26)}`;
    const ossKey = `materials/owner/${id}`;
    await registerOwnerMaterial(
      pool,
      {
        id,
        ownerId: OWNER,
        kind: 'source',
        mime: 'application/pdf',
        bytes: 5,
        originalName: name,
        ossKey,
      },
      { maxCount: 100, maxTotalBytes: 1_000_000 },
    );
    await bytes.put(ossKey, Buffer.from(name));
    const record = await finalizeOwnerMaterial(pool, id, 5, name);
    await pool.query('UPDATE owner_material SET created_at = $2 WHERE id = $1', [id, createdAt]);
    return record;
  }

  describe('the sweep of unused uploads', () => {
    it('keeps a reservation that publishes while the sweep waits for its row', async () => {
      const old = Date.now() - 48 * 60 * 60 * 1000;
      const material = await upload('published-meanwhile.pdf', old);
      await pool.query("UPDATE owner_material SET status = 'uploading' WHERE id = $1", [
        material.id,
      ]);
      // The sweep sees uploading until this publication commits.
      const reader = await pool.connect();
      try {
        await reader.query('BEGIN');
        await reader.query(
          "UPDATE owner_material SET status = 'ready', touched_at = $2 WHERE id = $1",
          [material.id, Date.now()],
        );
        // ...while the sweep, which chose the material from the old version,
        // waits for that row.
        const sweeping = sweepUnusedOwnerMaterialsNow();
        await expect
          .poll(
            async () =>
              (
                await admin.query(
                  `SELECT count(*)::int AS n FROM pg_stat_activity
                    WHERE wait_event_type = 'Lock' AND datname = current_database()`,
                )
              ).rows[0].n,
            UNTIL,
          )
          .toBeGreaterThan(0);
        await reader.query('COMMIT');
        expect(await sweeping).toEqual({ marked: 0, removed: 0 });
      } finally {
        reader.release();
      }
      expect(await getOwnerMaterial(pool, OWNER, material.id)).not.toBeNull();
      expect(bytes.objects.has(material.ossKey)).toBe(true);
    });

    it('keeps successful uploads whatever their age, and finishes deleted ones', async () => {
      const kept = await upload('kept.pdf', Date.now() - 48 * 60 * 60 * 1000);
      const deleted = await upload('deleted.pdf');
      await bytes.put(`${materialExtractionResultPrefix(deleted.ossKey)}1.json`, Buffer.from('{}'));
      await pool.query('UPDATE owner_material SET deleted_at = $2 WHERE id = $1', [
        deleted.id,
        Date.now(),
      ]);
      expect(await sweepUnusedOwnerMaterialsNow()).toEqual({ marked: 0, removed: 1 });
      expect(await getOwnerMaterial(pool, OWNER, kept.id)).not.toBeNull();
      expect([...bytes.objects.keys()]).toEqual([kept.ossKey]);
    });
  });

  describe('a stored result that links to its images', () => {
    let downloads: string[];
    beforeEach(() => {
      downloads = [];
      vi.spyOn(providerResultFetch, 'fetchProviderResultUrl').mockImplementation(async (url) => {
        downloads.push(url);
        if (url.endsWith('/broken')) return new Response('gone', { status: 404 });
        return new Response(new Uint8Array(PNG), { headers: { 'content-type': 'image/png' } });
      });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    /** The links bare, or wrapped as a base64 data URL as the parser used to do. */
    async function linkedMaterial(name: string, srcs: string[]) {
      const material = await upload(name);
      const resultKey = `${materialExtractionResultPrefix(material.ossKey)}1.json`;
      const images = srcs.map((src, index) => ({ id: `img_${index + 1}`, src, pageNumber: 1 }));
      await bytes.put(
        resultKey,
        Buffer.from(JSON.stringify({ version: 1, text: 'linked deck', pageCount: 1, images })),
      );
      await pool.query('UPDATE owner_material SET extraction = $2::jsonb WHERE id = $1', [
        material.id,
        JSON.stringify({ status: 'ready', resultKey }),
      ]);
      return material;
    }
    const wrapped = (url: string) => `data:image/png;base64,${url}`;

    it('a run downloads its images instead of decoding the URLs', async () => {
      const material = await linkedMaterial('old.pdf', [
        LINK('a'),
        wrapped(LINK('b')),
        LINK('broken'),
        '',
      ]);

      const analyzedMaterials = await defaultRunStepServices.analyzeMaterials(
        OWNER,
        [material.id],
        { log: console as never },
      );

      expect(analyzedMaterials.text).toContain('linked deck');
      expect(analyzedMaterials.images.map((image) => image.id)).toEqual(['img_1', 'img_2']);
      for (const image of analyzedMaterials.images) {
        expect(image.mimeType).toBe('image/png');
        expect(Buffer.from(image.bytes)).toEqual(PNG);
      }
      expect(downloads).toEqual([LINK('a'), LINK('b'), LINK('broken')]);
    });

    it('a run leaves out an image whose bytes cannot be read, and completes', async () => {
      const good = `data:image/png;base64,${PNG.toString('base64')}`;
      const material = await linkedMaterial('unreadable.pdf', [
        wrapped('/files/p1.jpg'),
        good,
        // Not base64, so taken as inline, but not decodable either.
        'data:image/png,%E0%A4%A',
      ]);

      const analyzedMaterials = await defaultRunStepServices.analyzeMaterials(
        OWNER,
        [material.id],
        { log: console as never },
      );

      expect(analyzedMaterials.images).toHaveLength(1);
      expect(Buffer.from(analyzedMaterials.images[0]!.bytes)).toEqual(PNG);
      expect(downloads).toEqual([]);
    });

    it('a run leaves out the images a stalled host does not answer in time', async () => {
      // More stalled images than per-image timeouts fit in the budget.
      const links = Array.from({ length: 60 }, (_, index) => LINK(`stall-${index + 1}`));
      const material = await linkedMaterial('stalled.pdf', links);
      vi.mocked(providerResultFetch.fetchProviderResultUrl).mockImplementation(
        () => new Promise<Response>(() => {}),
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let settled = false;
      const step = defaultRunStepServices
        .analyzeMaterials(OWNER, [material.id], { log: console as never })
        .finally(() => (settled = true));
      await vi.waitFor(() => expect(providerResultFetch.fetchProviderResultUrl).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(STEP_DEADLINES_MS.materialAnalysis);
      await vi.waitFor(() => expect(settled).toBe(true));
      const analyzedMaterials = await step;
      expect(analyzedMaterials.text).toContain('linked deck');
      expect(analyzedMaterials.images).toEqual([]);
      expect(vi.mocked(providerResultFetch.fetchProviderResultUrl).mock.calls.length).toBeLessThan(
        links.length,
      );
    });

    it('a caller abort still stops the run while images download', async () => {
      const material = await linkedMaterial('aborted.pdf', [LINK('stall-1')]);
      vi.mocked(providerResultFetch.fetchProviderResultUrl).mockImplementation(
        () => new Promise<Response>(() => {}),
      );
      const caller = new AbortController();
      const step = defaultRunStepServices.analyzeMaterials(OWNER, [material.id], {
        log: console as never,
        signal: caller.signal,
      });
      await vi.waitFor(() => expect(providerResultFetch.fetchProviderResultUrl).toHaveBeenCalled());
      caller.abort(new Error('run stopped'));
      await expect(step).rejects.toThrow('run stopped');
    });
  });
});

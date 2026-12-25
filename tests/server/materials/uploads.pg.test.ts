/**
 * Uploads in parts and the material commands on a real PostgreSQL: the PGlite
 * suite's scenarios, and those that need connections running in parallel.
 */
import { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MaterialQuotaExceededError } from '@/lib/persistence/owner-materials';
import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';
import {
  completeMaterialUploadOnce,
  deleteMaterialOnce,
  registerMaterialUploadOnce,
} from '@/lib/server/materials/keyed-commands';
import { readMaterialSnapshot } from '@/lib/server/materials/read';
import { receiveMaterialPart } from '@/lib/server/materials/uploads';
import { putMaterialPart } from '@/runtime/handlers/materials';

import {
  ACCOUNT,
  as,
  bootLibraryHarness,
  claimScenario,
  failureScenario,
  folderScenario,
  key,
  partOf,
  partsScenario,
  register,
  revisionScenario,
  twoPartFile,
  type LibraryHarness,
} from './_upload-scenarios';

const contractUrl = process.env.PG_CONTRACT_URL;
const account = as(ACCOUNT);
let serial = 0;

describe.skipIf(!contractUrl)(
  'material uploads and commands on PostgreSQL',
  { timeout: 60_000 },
  () => {
    let admin: Pool;
    let pool: Pool;
    let schema: string;

    async function boot(): Promise<LibraryHarness> {
      serial += 1;
      schema = `openmaic_material_uploads_test_${serial}`;
      admin = new Pool({ connectionString: contractUrl });
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.query(`CREATE SCHEMA ${schema}`);
      pool = new Pool({
        connectionString: contractUrl,
        options: `-c search_path=${schema}`,
        max: 12,
      });
      vi.stubEnv('ASSET_S3_BUCKET', '');
      const databaseUrl = `${contractUrl}${contractUrl!.includes('?') ? '&' : '?'}application_name=${schema}`;
      vi.stubEnv('DATABASE_URL', databaseUrl);
      return bootLibraryHarness(pool as never, databaseUrl);
    }

    afterEach(async () => {
      vi.unstubAllEnvs();
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    });

    it('uploads a file in parts', async () => {
      await partsScenario(await boot());
    });
    it('leaves nothing behind when any statement of a command fails', async () => {
      await failureScenario(await boot());
    });
    it('goes on for the account when its owner is claimed during an upload', async () => {
      await claimScenario(await boot());
    });
    it('counts every change a reader sees, and only those', async () => {
      await revisionScenario(await boot());
    });
    it('keeps folders, their numbers and their materials together', async () => {
      await folderScenario(await boot());
    });

    it.each([
      ['maxMaterialsPerOwner', 3],
      ['maxMaterialBytesPerOwner', 3_500],
    ] as const)('never exceeds %s with registrations at once', async (limit, value) => {
      await boot();
      const config = agentRuntimeConfig as unknown as Record<string, number>;
      const configured = config[limit]!;
      config[limit] = value;
      try {
        const outcomes = await Promise.allSettled(
          Array.from({ length: 8 }, () => register(Buffer.alloc(1_000))),
        );
        const refused = outcomes.filter((outcome) => outcome.status === 'rejected');
        expect(refused).toHaveLength(5);
        for (const { reason } of refused) expect(reason).toBeInstanceOf(MaterialQuotaExceededError);
        const { rows } = await pool.query('SELECT id FROM owner_material');
        expect(rows).toHaveLength(3);
      } finally {
        config[limit] = configured;
      }
    });

    it('registers once for one key sent several times at once', async () => {
      await boot();
      const upload = { name: 'tides.pdf', bytes: 5 };
      const answers = await Promise.all(
        Array.from({ length: 5 }, () =>
          registerMaterialUploadOnce(account, 'same', upload, new Headers()),
        ),
      );
      expect(new Set(answers.map(({ id }) => id)).size).toBe(1);
      expect(answers.filter(({ duplicate }) => !duplicate)).toHaveLength(1);
    });

    it('keeps every part of several sent at once, and one file of several completions', async () => {
      await boot();
      const file = twoPartFile();
      const id = await register(file);
      await Promise.all(
        [1, 2, 1, 2].map((number) =>
          receiveMaterialPart(account, id, number, partOf(file, number)),
        ),
      );
      const { upload } = (await readMaterialSnapshot(ACCOUNT, id))!;
      expect(upload!.parts.map(({ number }) => number)).toEqual([1, 2]);

      const answers = await Promise.all(
        Array.from({ length: 4 }, () => completeMaterialUploadOnce(account, key(), id)),
      );
      expect(new Set(answers.map(({ seq }) => seq)).size).toBe(1);
      const { rows } = await pool.query(
        'SELECT committed_at IS NULL AS pending FROM asset_entries',
      );
      expect(rows).toEqual([{ pending: false }]);
    });

    it('takes several uploads of the same file at once', async () => {
      await boot();
      const file = twoPartFile();
      const upload = async (delay: number) => {
        const id = await register(file);
        await new Promise((resolve) => setTimeout(resolve, delay));
        for (const number of [1, 2]) {
          await receiveMaterialPart(account, id, number, partOf(file, number));
        }
        await completeMaterialUploadOnce(account, key(), id);
      };
      for (let round = 0; round < 5; round += 1) {
        await Promise.all([0, 40, 80, 120].map(upload));
      }
      const { rows } = await pool.query('SELECT status FROM owner_material');
      expect(rows).toEqual(Array.from({ length: 20 }, () => ({ status: 'ready' })));
    });

    it('answers 503 for a part that lost a deadlock, so that the client sends it again', async () => {
      await boot();
      const file = Buffer.from('%PDF-1.7 small');
      const id = await register(file);
      await pool.query(`
        CREATE FUNCTION lose_deadlock() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$;
        CREATE TRIGGER lose_deadlock BEFORE INSERT ON asset_entries
          FOR EACH ROW EXECUTE FUNCTION lose_deadlock();`);
      const send = () =>
        putMaterialPart({
          caller: { principal: account },
          params: { id, number: '1' },
          body: file,
        } as never);
      expect(await send()).toMatchObject({ status: 503, headers: { 'retry-after': '2' } });
      await pool.query('DROP TRIGGER lose_deadlock ON asset_entries');
      expect(await send()).toMatchObject({ status: 200 });
    });

    it('either completes an upload or gives it up, when both come at once', async () => {
      await boot();
      const file = Buffer.from('%PDF-1.7 small');
      for (let round = 0; round < 5; round += 1) {
        const id = await register(file);
        await receiveMaterialPart(account, id, 1, file);
        const [completed, deleted] = await Promise.allSettled([
          completeMaterialUploadOnce(account, key(), id),
          deleteMaterialOnce(account, key(), id),
        ]);
        // Deleting always works; completing works when it came first.
        expect(deleted.status).toBe('fulfilled');
        if (completed.status === 'rejected') {
          expect(completed.reason).toMatchObject({ code: 'MATERIAL_NOT_FOUND' });
        }
        expect(await readMaterialSnapshot(ACCOUNT, id)).toBeNull();
        const { rows } = await pool.query(
          'SELECT 1 FROM asset_root_refs UNION ALL SELECT 1 FROM asset_entries WHERE committed_at IS NULL',
        );
        expect(rows).toEqual([]);
      }
    });
  },
);

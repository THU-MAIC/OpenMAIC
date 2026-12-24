/**
 * The material library's agent tools over PGlite: the thin adapters answer
 * what the shared operations decide, under the run's owner. With them, how an
 * upload from before the asset pool is read, extracted again and deleted.
 */
import { validateToolArguments } from '@earendil-works/pi-ai';
import { createHash, randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { presentTool } from '@/components/workbench/chat/tool-presentation';
import { createWorkbenchTranslator } from '@/lib/i18n/workbench';
import { createLogger } from '@/lib/logger';
import { createMaterialFolder, deleteMaterial } from '@/lib/persistence/material-library';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { ensureOwnerMaterialExtraction } from '@/lib/persistence/owner-material-extraction';
import { reclaimStaleOwnerMaterialUploads } from '@/lib/persistence/owner-materials';
import {
  attachOwnerMaterialsToSession,
  listOwnerLibrary,
} from '@/lib/persistence/session-material-links';
import {
  readSettledSources,
  startExtractionWatcher,
} from '@/lib/server/agent-runtime/extraction-watcher';
import { buildMaterialLibraryTools } from '@/lib/server/agent-runtime/material-library-tools';
import { buildMaterialTools } from '@/lib/server/agent-runtime/material-tools';
import { defaultRunStepServices } from '@/lib/server/generation/run/services';
import { runNextOwnerExtraction } from '@/lib/server/material-extraction/owner-extraction';
import { setMaterialByteStoreForTests } from '@/lib/server/materials/bytes';
import { contentDisposition } from '@/lib/server/materials/original-response';
import { listMaterials } from '@/lib/server/materials/read';
import type { ChatNode } from '@/lib/workbench/session-store';

import {
  ACCOUNT,
  ANON,
  bootLibraryHarness,
  seedCopy,
  seedDerivative,
  seedSession,
  type LibraryHarness,
} from '../persistence/_material-library-scenarios';
import { seedSource } from '../persistence/_owner-extraction-scenarios';
import { PGlitePool } from '../persistence/_pglite-pool';
import {
  getOwnerMaterial,
  finalizeOwnerMaterial,
  registerOwnerMaterial,
} from '../persistence/_owner-materials';

async function createFolder(h: LibraryHarness, name: string): Promise<{ id: string }> {
  const created = await createMaterialFolder(h.provider, {
    ownerId: ACCOUNT,
    name,
    fence: 'request',
  });
  if (created.status !== 'ok') throw new Error(created.status);
  return created.folder;
}

describe('material library tools (PGlite)', () => {
  let db: PGlite | undefined;
  /**
   * The data directory of a database with the whole schema, booted once for
   * the file. Starting a PGlite instance from nothing (initdb inside its WASM
   * build) was most of every test's time, about 1.2 s each in CI next to the
   * rest of the suite, and one of them now and then ran out the 5 s test
   * timeout. Each test still gets a database of its own, loaded from this
   * directory, at about a third of the cost.
   */
  let schemaDir: File | Blob | undefined;

  async function harnessOn(database: PGlite): Promise<LibraryHarness> {
    vi.stubEnv('ASSET_S3_BUCKET', '');
    const databaseUrl = `postgres://library-routes-${randomUUID()}`;
    vi.stubEnv('DATABASE_URL', databaseUrl);
    return bootLibraryHarness(new PGlitePool(database), databaseUrl);
  }

  beforeAll(async () => {
    const template = await PGlite.create();
    try {
      await harnessOn(template);
      schemaDir = await template.dumpDataDir('none');
    } finally {
      vi.unstubAllEnvs();
      await template.close();
    }
  });

  async function boot(): Promise<LibraryHarness> {
    db = await PGlite.create({ loadDataDir: schemaDir! });
    // Bootstraps again for this test's provider: on the loaded schema that
    // only confirms what is there.
    return harnessOn(db);
  }

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db?.close();
    db = undefined;
  });

  it('reads an upload from before the asset pool, and extracts one that failed again like any other', async () => {
    const h = await boot();
    await seedSession(h, 'legacy-session');
    const stored = Buffer.from(
      JSON.stringify({ version: 1, text: 'legacy searchable lesson', images: [] }),
    );
    const objects = new Map([
      ['classic-original', Buffer.from('original')],
      ['classic-original.extraction/1.json', stored],
    ]);
    const deleted: string[] = [];
    setMaterialByteStoreForTests({
      get: async (key) => {
        const bytes = objects.get(key);
        if (!bytes) throw new Error('missing private key');
        return bytes;
      },
      put: async () => {
        throw new Error('nothing is written in the older format');
      },
      delete: async (key) => void deleted.push(key),
      deletePrefix: async (prefix) => void deleted.push(prefix),
    });
    const course = async () =>
      (
        await defaultRunStepServices.analyzeMaterials(ACCOUNT, ['classic'], {
          log: createLogger('classic-material-test'),
        })
      ).text;
    const item = async () =>
      (await listMaterials(ACCOUNT, { limit: 10 })).materials.find(({ id }) => id === 'classic');
    try {
      await h.pool.query(
        `INSERT INTO owner_material
        (id, owner_id, kind, mime, bytes, oss_key, sha256, status, extraction, created_at)
        VALUES ('classic', $1, 'source', 'text/plain', 8, 'classic-original', $2, 'ready', $3::jsonb, 1)`,
        [
          ACCOUNT,
          createHash('sha256').update('original').digest('hex'),
          JSON.stringify({
            status: 'ready',
            resultKey: 'classic-original.extraction/1.json',
            resultBytes: stored.length,
          }),
        ],
      );
      const { materials, limits } = await listMaterials(ACCOUNT, { limit: 10 });
      expect(materials).toMatchObject([{ id: 'classic', processing: 'done' }]);
      expect(JSON.stringify(materials)).not.toContain('classic-original');
      expect(limits.usedBytes).toBe(8 + stored.length);
      expect(
        (await listOwnerLibrary(h.pool, ACCOUNT, { withTextOnly: true })).map((r) => r.id),
      ).toEqual(['classic']);
      await attachOwnerMaterialsToSession(h.provider, {
        ownerId: ACCOUNT,
        sessionId: 'legacy-session',
        materialIds: ['classic'],
      });
      const tools = buildMaterialTools({ sessionId: 'legacy-session' });
      const call = async (name: string, args: Record<string, unknown>) =>
        JSON.stringify(await tools.find((t) => t.name === name)!.execute('call', args as never));
      const read = await call('read_material', { materialId: 'classic', scope: 'library' });
      expect(read).toContain('legacy searchable lesson');
      expect(read).not.toContain('classic-original');
      expect(await readSettledSources(h.pool, ['classic'])).toEqual(['classic']);
      expect(await call('search_material', { query: 'searchable', scope: 'library' })).toContain(
        'classic',
      );
      expect(
        await call('wait_for_materials', { materialIds: ['classic'], timeoutSec: 0 }),
      ).toContain('"complete":true');
      expect(await course()).toContain('legacy searchable lesson');

      // One whose extraction failed is extracted again from its original.
      await h.pool.query(`UPDATE owner_material SET extraction = $1::jsonb WHERE id = 'classic'`, [
        JSON.stringify({ status: 'failed', errorCode: 'EXTRACTION_TIMEOUT', error: 'private' }),
      ]);
      expect(await item()).toMatchObject({
        processing: 'failed',
        failure: { reasonCode: 'service_unreachable' },
      });
      await call('extract_material', { materialId: 'classic', scope: 'library' });
      expect(await item()).toMatchObject({ processing: 'pending' });
      expect(
        await runNextOwnerExtraction({ persistence: h.provider, services: { document: null } }),
      ).toBe(true);
      expect(await item()).toMatchObject({ processing: 'done', textChars: 8 });
      expect(await course()).toContain('original');

      // Deleting it removes the original and the results stored beside it.
      const removal = { ownerId: ACCOUNT, materialId: 'classic', fence: 'request' as const };
      expect((await deleteMaterial(h.provider, removal)).status).toBe('deleted');
      expect(deleted).toEqual(
        expect.arrayContaining(['classic-original', 'classic-original.extraction/']),
      );
    } finally {
      setMaterialByteStoreForTests(null);
    }
  });

  it('does not remove committed bytes after a lost finalize response or a stale reservation scan', async () => {
    const h = await boot();
    await registerOwnerMaterial(
      h.pool as never,
      { id: 'late-finalize', ownerId: ACCOUNT, kind: 'source', bytes: 8, ossKey: 'late-key' },
      { maxCount: 100, maxTotalBytes: 1000 },
    );
    await h.pool.query(`UPDATE owner_material SET created_at = 1 WHERE id = 'late-finalize'`);
    const remove = vi.fn(async () => {});
    const query = h.pool.query.bind(h.pool);
    let published = false;
    const scanning = {
      ...h.provider,
      pool: {
        query: async <T extends Record<string, unknown>>(text: string, params?: unknown[]) => {
          const answer = await query<T>(text, params);
          if (!published && text.includes("status = 'uploading' AND created_at")) {
            published = true;
            await finalizeOwnerMaterial(h.pool, 'late-finalize', 8, 'digest');
          }
          return answer;
        },
      },
    };
    await reclaimStaleOwnerMaterialUploads(scanning, ACCOUNT, remove);
    expect(published).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    expect(await getOwnerMaterial(h.pool, ACCOUNT, 'late-finalize')).not.toBeNull();
  });

  it.each([
    ['zh-CN', '文件夹不存在或不可访问。', '资料不存在或不可访问。', '未移动任何资料。'],
    ['en-US', 'Folder not found.', 'Material not found.', 'Nothing was moved.'],
  ] as const)(
    'localizes genuine organization failures in %s without changing statuses',
    async (locale, folderMissing, materialMissing, moveRefused) => {
      await boot();
      const tools = buildMaterialLibraryTools({
        ownerId: ACCOUNT,
        sessionId: 'ses-run',
        locale: () => locale,
      });
      const run = (name: string, args: Record<string, unknown>) =>
        tools.find((tool) => tool.name === name)!.execute('call', args as never);
      const folder = await run('rename_material_folder', { folderId: 'missing', name: 'Updated' });
      expect(folder).toMatchObject({
        isError: true,
        details: { status: 'not_found' },
        content: [{ type: 'text', text: folderMissing }],
      });
      const source = await run('rename_material', { materialId: 'missing', name: 'Updated' });
      expect(source).toMatchObject({
        isError: true,
        details: { status: 'not_found' },
        content: [{ type: 'text', text: materialMissing }],
      });
      const move = await run('move_materials', {
        materialIds: ['private-internal-id'],
        folderId: 'top-level',
      });
      expect(move).toMatchObject({
        isError: true,
        details: { status: 'not_movable', materialIds: ['private-internal-id'] },
      });
      expect(JSON.stringify(move.content)).toContain(moveRefused);
      expect(move.content).toMatchObject([
        { text: expect.stringContaining('\nmaterialIds: private-internal-id') },
      ]);
    },
  );

  it('keeps organizing for the account in a run of the owner it was claimed from', async () => {
    const h = await boot();
    await seedSource(h, 'src-anon', { owner: ANON });
    await claimOwner(ANON, ACCOUNT, { provider: h.provider });

    const tools = buildMaterialLibraryTools({ ownerId: ANON, sessionId: 'ses-run' });
    const run = (name: string, args: Record<string, unknown>) =>
      tools.find((tool) => tool.name === name)!.execute('call', args as never) as Promise<{
        details: Record<string, unknown>;
        isError?: boolean;
      }>;
    const folder = await run('create_material_folder', { name: 'From the run' });
    expect(folder.details).toMatchObject({ status: 'created', created: true });
    expect(
      (
        await run('move_materials', {
          materialIds: ['src-anon'],
          folderId: folder.details.folderId,
        })
      ).details,
    ).toMatchObject({ status: 'moved' });
    expect(
      (await run('rename_material', { materialId: 'src-anon', name: 'Renamed' })).details,
    ).toMatchObject({
      status: 'renamed',
    });
    const listed = await run('list_material_folders', {});
    expect(listed.details.folders).toEqual([
      { folderId: folder.details.folderId, name: 'From the run', materialCount: 1 },
    ]);
    // Back to the top level: named in the page's word for the run's language (#1880).
    const englishTools = buildMaterialLibraryTools({
      ownerId: ANON,
      sessionId: 'ses-run',
      locale: () => 'en-US',
    });
    const outOfFolder = await englishTools
      .find((tool) => tool.name === 'move_materials')!
      .execute('call', { materialIds: ['src-anon'], folderId: 'top-level' } as never);
    expect(outOfFolder.details).toMatchObject({
      status: 'moved',
      folderId: null,
      folderLabel: 'Top level',
    });
    const refused = await run('move_materials', {
      materialIds: ['missing'],
      folderId: 'top-level',
    });
    expect(refused).toMatchObject({ isError: true, details: { status: 'not_movable' } });
  });

  it.each([
    'same id',
    'legacy id',
    'absent',
    'other session',
    'different id',
    'other source',
  ] as const)(
    'reports legacy session copies by source id only for this conversation: %s',
    async (copy) => {
      const h = await boot();
      await seedSource(h, 'shadow-source');
      await seedSession(h, 'ses-run');
      await seedSession(h, 'ses-other');
      if (copy !== 'absent') {
        await seedCopy(
          h,
          copy === 'other session' ? 'ses-other' : 'ses-run',
          copy === 'different id' ? 'different-copy' : 'shadow-source',
          copy === 'legacy id'
            ? null
            : copy === 'other source'
              ? 'another-source'
              : 'shadow-source',
        );
      }
      const before = await h.pool.query(
        'SELECT * FROM agent_session_materials ORDER BY session_id, id',
      );
      const tools = buildMaterialLibraryTools({ ownerId: ACCOUNT, sessionId: 'ses-run' });
      const run = (name: string, args: Record<string, unknown>) =>
        tools.find((tool) => tool.name === name)!.execute('call', args as never);
      const target = await createFolder(h, 'Copy target');
      const expectedResults = [
        { status: 'renamed', materialId: 'shadow-source', name: 'Library name' },
        { status: 'moved', materialIds: ['shadow-source'], folderId: target.id, movedCount: 1 },
      ];
      const actual = [
        await run('rename_material', { materialId: 'shadow-source', name: 'Library name' }),
        await run('move_materials', { materialIds: ['shadow-source'], folderId: target.id }),
      ];
      const hasCopy = copy === 'same id' || copy === 'legacy id' || copy === 'different id';
      actual.forEach((value, index) => {
        const details = expectedResults[index]!;
        const text = JSON.stringify(details, null, 2);
        expect(value).toEqual({
          details: hasCopy ? { ...details, sessionCopyIds: ['shadow-source'] } : details,
          content: [
            {
              type: 'text',
              text: hasCopy
                ? `${text}\nThis conversation reads its own earlier copy of shadow-source; the copy keeps its previous name and folder.`
                : text,
            },
          ],
        });
      });
      expect(
        (
          await h.pool.query('SELECT display_name, folder_id FROM owner_material WHERE id = $1', [
            'shadow-source',
          ])
        ).rows[0],
      ).toMatchObject({
        display_name: 'Library name',
        folder_id: target.id,
      });
      expect(
        (await h.pool.query('SELECT * FROM agent_session_materials ORDER BY session_id, id')).rows,
      ).toEqual(before.rows);
    },
  );

  it.each(['rename_material', 'move_materials'] as const)(
    'keeps committed %s successful when the session-copy notice query fails',
    async (name) => {
      const h = await boot();
      await seedSource(h, 'notice-failure');
      await seedSession(h, 'ses-run');
      await seedCopy(h, 'ses-run', 'notice-failure', 'notice-failure');
      const target = await createFolder(h, 'Failure target');
      const tools = buildMaterialLibraryTools({ ownerId: ACCOUNT, sessionId: 'ses-run' });
      const originalQuery = h.pool.query.bind(h.pool);
      const query = vi.spyOn(h.pool, 'query').mockImplementation(async (sql, params) => {
        if (sql.startsWith('SELECT COALESCE(owner_material_id, id) AS id')) {
          throw new Error('notice query unavailable');
        }
        return originalQuery(sql, params);
      });
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const args =
          name === 'rename_material'
            ? { materialId: 'notice-failure', name: 'Committed' }
            : { materialIds: ['notice-failure'], folderId: target.id };
        const expected =
          name === 'rename_material'
            ? { status: 'renamed', materialId: 'notice-failure', name: 'Committed' }
            : {
                status: 'moved',
                materialIds: ['notice-failure'],
                folderId: target.id,
                movedCount: 1,
              };
        const value = await tools
          .find((tool) => tool.name === name)!
          .execute('call', args as never);
        expect(value).toEqual({
          details: expected,
          content: [{ type: 'text', text: JSON.stringify(expected, null, 2) }],
        });
        expect(warning).toHaveBeenCalledWith(
          '[MaterialLibraryTools] Session-copy notice unavailable',
        );
        expect(
          (
            await originalQuery(
              'SELECT display_name, folder_id FROM owner_material WHERE id = $1',
              ['notice-failure'],
            )
          ).rows[0],
        ).toMatchObject(
          name === 'rename_material' ? { display_name: 'Committed' } : { folder_id: target.id },
        );
        expect(
          (
            await originalQuery<{ title: string }>(
              'SELECT title FROM agent_session_materials WHERE id = $1',
              ['notice-failure'],
            )
          ).rows,
        ).toEqual([{ title: 'copy.pdf' }]);
      } finally {
        query.mockRestore();
        warning.mockRestore();
      }
    },
  );

  it('tells the client only about changes the run actually made', async () => {
    const h = await boot();
    await seedSource(h, 'src-a');
    const changes: unknown[] = [];
    const tools = buildMaterialLibraryTools({
      sessionId: 'ses-run',
      ownerId: ACCOUNT,
      onLibraryChanged: (change) => changes.push(change),
    });
    const run = (name: string, args: Record<string, unknown>) =>
      tools.find((tool) => tool.name === name)!.execute('call', args as never) as Promise<{
        details: Record<string, unknown>;
      }>;
    const folder = await run('create_material_folder', { name: 'Unit 1' });
    await run('create_material_folder', { name: 'unit 1' });
    await run('rename_material_folder', { folderId: folder.details.folderId, name: 'Unit 1' });
    await run('move_materials', { materialIds: ['src-a'], folderId: folder.details.folderId });
    await run('move_materials', { materialIds: ['src-a'], folderId: folder.details.folderId });
    await run('move_materials', { materialIds: ['missing'], folderId: 'top-level' });
    await run('rename_material', { materialId: 'src-a', name: 'src-a.pdf' });
    await run('rename_material', { materialId: 'src-a', name: 'Lesson' });
    expect(changes).toEqual([
      { library: 'materials', change: 'folder_created', folderId: folder.details.folderId },
      {
        library: 'materials',
        change: 'materials_moved',
        materialIds: ['src-a'],
        folderId: folder.details.folderId,
      },
      { library: 'materials', change: 'material_renamed', materialId: 'src-a' },
    ]);
  });

  it('reports an extraction that settles after a wait timed out, without another wait', async () => {
    const h = await boot();
    await seedSource(h, 'src-a');
    await seedSession(h, 'ses-1');
    const changes: unknown[] = [];
    const watcher = startExtractionWatcher({
      intervalMs: 20,
      onSettled: (materialIds) =>
        changes.push({ library: 'materials', change: 'extraction_settled', materialIds }),
    });
    let clock = 0;
    const materialTools = buildMaterialTools({
      sessionId: 'ses-1',
      now: () => clock,
      waitForDelay: async (milliseconds) => {
        clock += milliseconds;
      },
      onLibraryChanged: (change) => changes.push(change),
      extractionWatcher: watcher,
    });
    const tool = (name: string) => materialTools.find((candidate) => candidate.name === name)!;
    try {
      await tool('extract_material').execute('call', {
        materialId: 'src-a',
        scope: 'library',
      } as never);
      // Started again: already pending, not started a second time, no second event.
      await tool('extract_material').execute('call', {
        materialId: 'src-a',
        scope: 'library',
      } as never);
      const waited = (await tool('wait_for_materials').execute('call', {
        materialIds: ['src-a'],
        scope: 'library',
        timeoutSec: 1,
      } as never)) as { details: { timedOut: boolean } };
      expect(waited.details.timedOut).toBe(true);
      expect(changes).toEqual([
        { library: 'materials', change: 'extraction_started', materialIds: ['src-a'] },
      ]);

      // The worker finishes later; the agent does not wait again.
      expect(await runNextOwnerExtraction(h.deps())).toBe(true);
      for (let attempt = 0; attempt < 200 && changes.length < 2; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(changes).toEqual([
        { library: 'materials', change: 'extraction_started', materialIds: ['src-a'] },
        { library: 'materials', change: 'extraction_settled', materialIds: ['src-a'] },
      ]);

      // A later wait that sees it done reports nothing more.
      await tool('wait_for_materials').execute('call', {
        materialIds: ['src-a'],
        scope: 'library',
        timeoutSec: 1,
      } as never);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(changes).toHaveLength(2);
    } finally {
      watcher.stop();
    }
  });

  it('reports a settlement a wait sees once, and nothing for a source the run never watched', async () => {
    const h = await boot();
    await seedSource(h, 'src-a');
    await seedSource(h, 'src-done');
    await h.pool.query(
      `UPDATE owner_material SET extraction = '{"status":"done"}'::jsonb WHERE id = 'src-done'`,
    );
    await seedSession(h, 'ses-1');
    const settled: string[][] = [];
    const watcher = startExtractionWatcher({
      intervalMs: 60_000,
      onSettled: (materialIds) => settled.push(materialIds),
    });
    const materialTools = buildMaterialTools({
      sessionId: 'ses-1',
      waitForDelay: async () => undefined,
      extractionWatcher: watcher,
    });
    const tool = (name: string) => materialTools.find((candidate) => candidate.name === name)!;
    try {
      await tool('extract_material').execute('call', {
        materialId: 'src-a',
        scope: 'library',
      } as never);
      await h.pool.query(
        `UPDATE owner_material SET extraction = '{"status":"failed"}'::jsonb,
                extraction_error = 'unreadable' WHERE id = 'src-a'`,
      );
      for (let round = 0; round < 2; round += 1) {
        await tool('wait_for_materials').execute('call', {
          materialIds: ['src-a', 'src-done'],
          scope: 'library',
          timeoutSec: 1,
        } as never);
      }
      expect(settled).toEqual([['src-a']]);
    } finally {
      watcher.stop();
    }
  });

  it('reports a settlement during a wait that first saw the source in progress', async () => {
    const h = await boot();
    await seedSource(h, 'src-a');
    await seedSession(h, 'ses-1');
    // Started by an earlier run: this run never extracted it, it only waits.
    await ensureOwnerMaterialExtraction(h.provider.withTransaction, ACCOUNT, 'src-a');
    const settled: string[][] = [];
    const watcher = startExtractionWatcher({
      intervalMs: 60_000,
      onSettled: (materialIds) => settled.push(materialIds),
    });
    const wait = buildMaterialTools({
      sessionId: 'ses-1',
      // The worker finishes while the wait is between two looks.
      waitForDelay: async () => {
        await runNextOwnerExtraction(h.deps());
      },
      extractionWatcher: watcher,
    }).find((candidate) => candidate.name === 'wait_for_materials')!;
    try {
      const waited = (await wait.execute('call', {
        materialIds: ['src-a'],
        scope: 'library',
        timeoutSec: 1,
      } as never)) as { details: { complete: boolean } };
      expect(waited.details.complete).toBe(true);
      expect(settled).toEqual([['src-a']]);
    } finally {
      watcher.stop();
    }
  });

  /** ses-1 holds a pre-link copy and links src-a (with img-a1); src-loose is not attached. */
  it('counts in the tool row only the sources that actually moved', async () => {
    const h = await boot();
    await seedSource(h, 'src-in');
    await seedSource(h, 'src-out');
    await seedDerivative(h, 'img-out', 'src-out');
    const tools = buildMaterialLibraryTools({ ownerId: ACCOUNT, sessionId: 'ses-run' });
    const run = (name: string, args: Record<string, unknown>) =>
      tools.find((tool) => tool.name === name)!.execute('call', args as never) as Promise<{
        details: Record<string, unknown>;
      }>;
    const folder = await run('create_material_folder', { name: 'Unit 1' });
    await run('move_materials', { materialIds: ['src-in'], folderId: folder.details.folderId });

    const moved = await run('move_materials', {
      materialIds: ['src-in', 'src-out'],
      folderId: folder.details.folderId,
    });
    // One source moved (its derivative with it, not counted); one was there already.
    expect(moved.details).toMatchObject({ status: 'moved', movedCount: 1 });
    const row = presentTool(
      {
        key: 'k',
        kind: 'tool',
        text: '',
        toolCallId: 'c',
        toolName: 'move_materials',
        toolArgs: {},
        toolState: 'done',
        toolDetails: moved.details,
      } as ChatNode,
      [],
      createWorkbenchTranslator('en-US'),
    );
    expect(row.chips.map((chip) => chip.label)).toEqual(['1 material']);
  });

  it('names the file safely whatever the uploaded name holds', () => {
    expect(contentDisposition('attachment', '../a\\b/c.txt', 'mat-1')).toBe(
      `attachment; filename=".._a_b_c.txt"; filename*=UTF-8''.._a_b_c.txt`,
    );
    expect(contentDisposition('inline', ' \r\n ', 'mat-1')).toBe(
      `inline; filename="mat-1"; filename*=UTF-8''mat-1`,
    );
    expect(contentDisposition('attachment', "it's (1)*.png", 'mat-1')).toBe(
      `attachment; filename="it's (1)*.png"; filename*=UTF-8''it%27s%20%281%29%2A.png`,
    );
  });
  it('moves to and lists the top level through real pi-ai argument validation', async () => {
    const h = await boot();
    await seedSession(h, 'ses-validation');
    await seedSource(h, 'validated-source');
    const tools = [
      ...buildMaterialLibraryTools({ ownerId: ACCOUNT, sessionId: 'ses-validation' }),
      ...buildMaterialTools({ sessionId: 'ses-validation' }),
    ];
    const run = async (name: string, args: Record<string, unknown>) => {
      const tool = tools.find((tool) => tool.name === name)!;
      const validated = validateToolArguments(tool, {
        type: 'toolCall',
        id: 'call',
        name,
        arguments: args,
      });
      return tool.execute('call', validated as never) as Promise<{
        details: Record<string, unknown>;
      }>;
    };
    const folder = await run('create_material_folder', { name: 'Validation' });
    await run('move_materials', {
      materialIds: ['validated-source'],
      folderId: folder.details.folderId,
    });
    expect(
      (await run('list_materials', { scope: 'library', folderId: 'top-level' })).details.materials,
    ).toEqual([]);
    const moved = await run('move_materials', {
      materialIds: ['validated-source'],
      folderId: 'top-level',
    });
    expect(moved.details).toMatchObject({ status: 'moved', folderId: null });
    expect(
      (await run('list_materials', { scope: 'library', folderId: 'top-level' })).details.materials,
    ).toEqual([expect.objectContaining({ materialId: 'validated-source', folderId: null })]);
    expect(
      (await run('list_materials', { scope: 'library', folderId: folder.details.folderId })).details
        .materials,
    ).toEqual([]);
    expect((await run('list_materials', { scope: 'library' })).details.materials).toHaveLength(1);
  });
});

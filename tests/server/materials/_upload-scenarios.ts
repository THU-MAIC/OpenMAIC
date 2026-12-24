/**
 * Uploading a material in parts and the keyed material commands
 * (`lib/server/materials/uploads.ts`, `keyed-commands.ts`, `read.ts`): the
 * scenarios, shared by the PGlite suite and the PostgreSQL one, which adds the
 * cases that need connections running in parallel.
 */
import { createHash } from 'node:crypto';

import { AssetQuotaExceededError, PgAssetStore } from '@openmaic/storage/asset/pg';
import { expect, vi } from 'vitest';

import { claimOwner } from '@/lib/persistence/owner-claims';
import {
  claimNextOwnerMaterialExtraction,
  heartbeatOwnerMaterialExtraction,
} from '@/lib/persistence/owner-material-extraction';
import {
  getReadyOwnerMaterials,
  MaterialQuotaExceededError,
  reclaimStaleOwnerMaterialUploads,
  startOwnerMaterialExtractions,
} from '@/lib/persistence/owner-materials';
import { readResourceRevisions } from '@/lib/persistence/resource-revisions';
import { CommandKeyReusedError } from '@/lib/persistence/runtime-commands';
import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { awaitOwnerMaterialExtractions } from '@/lib/server/materials/extraction';
import {
  completeMaterialUploadOnce,
  createMaterialFolderOnce,
  deleteMaterialFolderOnce,
  deleteMaterialOnce,
  moveMaterialOnce,
  processMaterialOnce,
  registerMaterialUploadOnce,
  renameMaterialFolderOnce,
  renameMaterialOnce,
  stopMaterialProcessingOnce,
} from '@/lib/server/materials/keyed-commands';
import { readOwnerMaterialBytes } from '@/lib/server/materials/owner-material-bytes';
import { readMaterialSnapshot } from '@/lib/server/materials/read';
import { receiveMaterialPart } from '@/lib/server/materials/uploads';
import { MATERIAL_PART_BYTES } from '@/runtime/contract/schema/materials';

import {
  ACCOUNT,
  ANON,
  OTHER,
  type LibraryHarness,
} from '../../persistence/_material-library-scenarios';
import { rootsOf } from '../../persistence/_owner-extraction-scenarios';

export { ACCOUNT, bootLibraryHarness } from '../../persistence/_material-library-scenarios';
export type { LibraryHarness };

export const as = (ownerId: string): OwnerPrincipal => ({
  ownerId,
  kind: ownerId.startsWith('anon:') ? 'anonymous' : 'user',
  roles: new Set(),
  assurance: 'verified',
});

const account = as(ACCOUNT);
let keys = 0;
export const key = () => `key-${(keys += 1)}`;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const refusal = (code: string, details = {}) => expect.objectContaining({ code, details });

/** A PDF of one full part and `extra` more bytes. */
export function twoPartFile(extra = 10): Buffer {
  const file = Buffer.alloc(MATERIAL_PART_BYTES + extra, 'tides ');
  file.write('%PDF-1.7\n');
  return file;
}

export const partOf = (file: Buffer, number: number) =>
  file.subarray((number - 1) * MATERIAL_PART_BYTES, number * MATERIAL_PART_BYTES);

const smallFile = Buffer.from('%PDF-1.7 small');

export async function register(
  file: Buffer,
  { owner = account, ...more }: { owner?: OwnerPrincipal; name?: string; sha256?: string } = {},
): Promise<string> {
  const upload = { name: 'tides.pdf', bytes: file.byteLength, ...more };
  return (await registerMaterialUploadOnce(owner, key(), upload)).id;
}

/** A small material, uploaded and complete. */
async function uploaded(file = smallFile): Promise<string> {
  const id = await register(file);
  await receiveMaterialPart(account, id, 1, file);
  await completeMaterialUploadOnce(account, key(), id);
  return id;
}

const rows = async (h: LibraryHarness, sql: string, params: unknown[] = []) =>
  (await h.pool.query<Record<string, unknown>>(sql, params)).rows;

/** Everything a command may write. */
async function contents(h: LibraryHarness): Promise<unknown> {
  const tables = [
    'owner_material',
    'material_folders',
    'asset_entries',
    'asset_root_refs',
    'runtime_commands',
    'resource_revisions',
  ];
  const state: Record<string, unknown> = {};
  for (const table of tables) {
    state[table] = (
      await rows(h, `SELECT to_jsonb(t) AS row FROM ${table} AS t ORDER BY to_jsonb(t)::text`)
    ).map(({ row }) => row);
  }
  return state;
}

const entriesOf = (h: LibraryHarness) =>
  rows(h, 'SELECT principal, committed_at IS NULL AS pending FROM asset_entries');

export async function partsScenario(h: LibraryHarness): Promise<void> {
  const file = twoPartFile();
  const folder = await createMaterialFolderOnce(account, key(), 'Unit 1');
  const upload = {
    name: 'C:\\lessons\\Tides and moon.pdf',
    bytes: file.byteLength,
    folderId: folder.id,
    sha256: sha256(file).toUpperCase(),
  };
  const registerKey = key();
  const registered = await registerMaterialUploadOnce(account, registerKey, upload);
  expect(registered).toMatchObject({ seq: 1, duplicate: false });
  const { id } = registered;
  expect(await registerMaterialUploadOnce(account, registerKey, upload)).toEqual({
    id,
    seq: 1,
    duplicate: true,
  });
  await expect(
    registerMaterialUploadOnce(account, registerKey, { ...upload, bytes: 1 }),
  ).rejects.toBeInstanceOf(CommandKeyReusedError);

  // The connection was lost after the second part: the snapshot says what is missing.
  await receiveMaterialPart(account, id, 2, partOf(file, 2));
  const partial = await readMaterialSnapshot(ACCOUNT, id);
  expect(partial).toMatchObject({
    id,
    seq: 2,
    name: 'Tides and moon.pdf',
    mimeType: 'application/pdf',
    bytes: file.byteLength,
    folderId: folder.id,
    processing: 'idle',
    images: [],
    upload: {
      partBytes: MATERIAL_PART_BYTES,
      parts: [{ number: 2, bytes: 10, sha256: sha256(partOf(file, 2)) }],
    },
  });
  await expect(completeMaterialUploadOnce(account, key(), id)).rejects.toEqual(
    refusal('UPLOAD_INCOMPLETE', { missingParts: [1] }),
  );
  for (const command of [
    () => renameMaterialOnce(account, key(), id, 'Early'),
    () => moveMaterialOnce(account, key(), id, null),
    () => processMaterialOnce(account, key(), id),
    () => stopMaterialProcessingOnce(account, key(), id),
  ]) {
    await expect(command()).rejects.toEqual(refusal('UPLOAD_INCOMPLETE'));
  }

  await receiveMaterialPart(account, id, 1, partOf(file, 1));
  // The same bytes again are not a change.
  await receiveMaterialPart(account, id, 1, partOf(file, 1));
  expect(await entriesOf(h)).toHaveLength(2);
  const completeKey = key();
  const completed = await completeMaterialUploadOnce(account, completeKey, id);
  expect(completed).toEqual({ id, seq: 4, duplicate: false });
  expect(await completeMaterialUploadOnce(account, completeKey, id)).toEqual({
    ...completed,
    duplicate: true,
  });
  // A client that lost the answer and its key.
  expect(await completeMaterialUploadOnce(account, key(), id)).toEqual(completed);

  const snapshot = await readMaterialSnapshot(ACCOUNT, id);
  expect(snapshot).toMatchObject({ seq: 4, processing: 'pending', folderId: folder.id });
  expect(snapshot).not.toHaveProperty('upload');
  const [record] = await getReadyOwnerMaterials(h.pool as never, ACCOUNT, [id]);
  expect(record!.sha256).toBe(sha256(file));
  expect((await readOwnerMaterialBytes(record!)).equals(file)).toBe(true);
  // The parts are gone, and only the file is left.
  expect(await entriesOf(h)).toEqual([{ principal: expect.any(String), pending: false }]);
  expect(await rootsOf(h, id)).toEqual([record!.assetId]);
  await expect(receiveMaterialPart(account, id, 1, partOf(file, 1))).rejects.toEqual(
    refusal('MATERIAL_NOT_FOUND'),
  );
}

export async function wrongPartScenario(h: LibraryHarness): Promise<void> {
  const file = twoPartFile();
  const id = await register(file, { sha256: sha256(file) });
  const wrong = Buffer.from(partOf(file, 1));
  wrong[100]! ^= 1;
  await receiveMaterialPart(account, id, 1, wrong);
  await receiveMaterialPart(account, id, 2, partOf(file, 2));
  await expect(completeMaterialUploadOnce(account, key(), id)).rejects.toEqual(
    refusal('CONTENT_MISMATCH'),
  );
  // Nothing has to be sent again but the part whose digest differs.
  const { upload } = (await readMaterialSnapshot(ACCOUNT, id))!;
  const differing = upload!.parts.filter(
    (part) => part.sha256 !== sha256(partOf(file, part.number)),
  );
  expect(differing.map((part) => part.number)).toEqual([1]);
  await receiveMaterialPart(account, id, 1, partOf(file, 1));
  await completeMaterialUploadOnce(account, key(), id);
  const [record] = await getReadyOwnerMaterials(h.pool as never, ACCOUNT, [id]);
  expect(record!.sha256).toBe(sha256(file));
  expect(await entriesOf(h)).toHaveLength(1);
}

/** What another request does to an upload while its parts are being read. */
export async function changedMeanwhileScenario(h: LibraryHarness): Promise<void> {
  const { assetStore } = h.provider;
  const resolve = assetStore.resolve.bind(assetStore);
  const completeWhile = async (id: string, meanwhile: () => Promise<unknown>, first: boolean) => {
    const read = vi.spyOn(assetStore, 'resolve').mockImplementationOnce(async (...args) => {
      const answer = first ? null : await resolve(...args);
      await meanwhile();
      return first ? resolve(...args) : answer;
    });
    try {
      return await completeMaterialUploadOnce(account, key(), id);
    } finally {
      read.mockRestore();
    }
  };
  const other = Buffer.from('%PDF-1.7 other');
  for (const first of [true, false]) {
    // Another completion was faster: the parts are gone, and the material is there.
    const twice = await register(smallFile);
    await receiveMaterialPart(account, twice, 1, smallFile);
    const complete = () => completeMaterialUploadOnce(account, key(), twice);
    expect(await completeWhile(twice, complete, first)).toMatchObject({ id: twice, seq: 3 });

    // A part was sent again: what was checked is not what is there.
    const id = await register(smallFile);
    await receiveMaterialPart(account, id, 1, smallFile);
    const replace = () => receiveMaterialPart(account, id, 1, other);
    await expect(completeWhile(id, replace, first)).rejects.toEqual(refusal('CONTENT_MISMATCH'));
    await completeMaterialUploadOnce(account, key(), id);
    const [record] = await getReadyOwnerMaterials(h.pool as never, ACCOUNT, [id]);
    expect(record!.sha256).toBe(sha256(other));
  }
}

export async function refusalScenario(h: LibraryHarness): Promise<void> {
  const before = await contents(h);
  const attempt = (more: object) =>
    registerMaterialUploadOnce(account, key(), { name: 'tides.pdf', bytes: 5, ...more });
  await expect(attempt({ name: 'tides.exe' })).rejects.toEqual(refusal('UNSUPPORTED_TYPE'));
  await expect(attempt({ name: 'folder/' })).rejects.toEqual(refusal('INVALID_NAME'));
  for (const bytes of [0, 1.5, 10 ** 12]) {
    await expect(attempt({ bytes })).rejects.toEqual(
      refusal('INVALID_SIZE', { maxBytes: expect.any(Number) }),
    );
  }
  await expect(attempt({ folderId: 'none' })).rejects.toEqual(refusal('FOLDER_NOT_FOUND'));
  expect(await contents(h)).toEqual(before);

  const file = twoPartFile();
  const id = await register(file);
  const registered = await contents(h);
  for (const [number, bytes] of [
    [0, partOf(file, 1)],
    [1.5, partOf(file, 1)],
    [1, partOf(file, 2)],
    [2, partOf(file, 1)],
    [3, partOf(file, 2)],
  ] as const) {
    await expect(receiveMaterialPart(account, id, number, bytes)).rejects.toEqual(
      refusal('INVALID_PART'),
    );
  }
  // Another owner's upload is as missing as one that never was.
  for (const [owner, material] of [
    [as(OTHER), id],
    [account, 'mat-none'],
  ] as const) {
    await expect(receiveMaterialPart(owner, material, 2, partOf(file, 2))).rejects.toEqual(
      refusal('MATERIAL_NOT_FOUND'),
    );
    for (const command of [
      () => completeMaterialUploadOnce(owner, key(), material),
      () => renameMaterialOnce(owner, key(), material, 'Name'),
      () => moveMaterialOnce(owner, key(), material, null),
      () => processMaterialOnce(owner, key(), material),
      () => stopMaterialProcessingOnce(owner, key(), material),
      () => deleteMaterialOnce(owner, key(), material),
    ]) {
      await expect(command()).rejects.toEqual(refusal('MATERIAL_NOT_FOUND'));
    }
    expect(await readMaterialSnapshot(owner.ownerId, material)).toBeNull();
  }
  expect(await contents(h)).toEqual(registered);

  // Not a PDF, whatever its name says.
  const text = await register(Buffer.from('hello'));
  await receiveMaterialPart(account, text, 1, Buffer.from('hello'));
  await expect(completeMaterialUploadOnce(account, key(), text)).rejects.toEqual(
    refusal('CONTENT_MISMATCH'),
  );
}

export async function expiryScenario(h: LibraryHarness): Promise<void> {
  const id = await register(smallFile);
  await receiveMaterialPart(account, id, 1, smallFile);
  await h.pool.query('UPDATE owner_material SET created_at = created_at - 86400000 WHERE id = $1', [
    id,
  ]);
  expect(await readMaterialSnapshot(ACCOUNT, id)).toBeNull();
  await expect(completeMaterialUploadOnce(account, key(), id)).rejects.toEqual(
    refusal('MATERIAL_NOT_FOUND'),
  );
  // The next upload removes its reservation.
  await register(smallFile);
  expect(await rows(h, 'SELECT id FROM owner_material WHERE id = $1', [id])).toEqual([]);
}

export async function abandonScenario(h: LibraryHarness): Promise<void> {
  const file = twoPartFile();
  const id = await register(file);
  await receiveMaterialPart(account, id, 1, partOf(file, 1));
  const deleteKey = key();
  const deleted = await deleteMaterialOnce(account, deleteKey, id);
  expect(deleted).toEqual({ id, seq: 3, duplicate: false });
  expect(await deleteMaterialOnce(account, deleteKey, id)).toEqual({ ...deleted, duplicate: true });
  expect(await entriesOf(h)).toEqual([]);
  expect(await readMaterialSnapshot(ACCOUNT, id)).toBeNull();
  await expect(receiveMaterialPart(account, id, 2, partOf(file, 2))).rejects.toEqual(
    refusal('MATERIAL_NOT_FOUND'),
  );
  const config = agentRuntimeConfig as { maxMaterialsPerOwner: number };
  const { maxMaterialsPerOwner } = config;
  config.maxMaterialsPerOwner = 1;
  try {
    // Its place in the quota is free, and one more is one too many.
    await register(smallFile);
    await expect(register(smallFile)).rejects.toBeInstanceOf(MaterialQuotaExceededError);
  } finally {
    config.maxMaterialsPerOwner = maxMaterialsPerOwner;
  }
  await h.pool.query('UPDATE owner_material SET created_at = created_at - 86400001 WHERE id = $1', [
    id,
  ]);
  await reclaimStaleOwnerMaterialUploads(h.provider, ACCOUNT, async () => {});
  expect(await rows(h, 'SELECT id FROM owner_material WHERE id = $1', [id])).toEqual([]);
}

interface Client {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  release(): void;
}

/**
 * Run `command` once for every statement of its transactions, with that
 * statement failing in the database, and expect nothing to have changed; then
 * let it through.
 */
async function failingAtEveryStep(h: LibraryHarness, command: () => Promise<unknown>) {
  const pool = h.pool as unknown as { connect(callback?: unknown): Promise<Client> };
  const connect = pool.connect.bind(pool);
  const before = await contents(h);
  for (let failAt = 1; ; failAt += 1) {
    let statements = 0;
    pool.connect = async (callback?: unknown) => {
      // `pool.query` takes its connection this way.
      if (callback) return connect(callback);
      const client = await connect();
      return {
        query: (text, params) => {
          if (/^\s*(BEGIN|ROLLBACK)/i.test(text)) return client.query(text, params);
          statements += 1;
          return statements === failAt ? client.query('SELECT 1 / 0') : client.query(text, params);
        },
        release: () => client.release(),
      };
    };
    const outcome = await command().then(
      () => 'done',
      () => 'failed',
    );
    pool.connect = connect;
    if (statements < failAt) {
      expect(outcome).toBe('done');
      expect(failAt).toBeGreaterThan(3);
      return;
    }
    expect({ failAt, outcome }).toEqual({ failAt, outcome: 'failed' });
    expect(await contents(h)).toEqual(before);
  }
}

export async function failureScenario(h: LibraryHarness): Promise<void> {
  // The code under test never retries, so each command is one attempt per statement.
  const folder = await createMaterialFolderOnce(account, key(), 'Unit 1');
  await failingAtEveryStep(h, () =>
    registerMaterialUploadOnce(account, 'register', {
      name: 'tides.pdf',
      bytes: smallFile.byteLength,
      folderId: folder.id,
    }),
  );
  const [{ id }] = (await rows(h, 'SELECT id FROM owner_material')) as [{ id: string }];
  await receiveMaterialPart(account, id, 1, Buffer.from('%PDF-1.7 wrong'));
  await failingAtEveryStep(h, () => receiveMaterialPart(account, id, 1, smallFile));
  await failingAtEveryStep(h, () => completeMaterialUploadOnce(account, key(), id));
  await failingAtEveryStep(h, () => stopMaterialProcessingOnce(account, key(), id));
  await failingAtEveryStep(h, () => processMaterialOnce(account, key(), id));
  await failingAtEveryStep(h, () => renameMaterialOnce(account, key(), id, 'Moon'));
  await failingAtEveryStep(h, () => moveMaterialOnce(account, key(), id, null));
  await failingAtEveryStep(h, () => deleteMaterialOnce(account, key(), id));

  const abandoned = await register(smallFile);
  await receiveMaterialPart(account, abandoned, 1, smallFile);
  await failingAtEveryStep(h, () => deleteMaterialOnce(account, key(), abandoned));

  await failingAtEveryStep(h, () => createMaterialFolderOnce(account, key(), 'Unit 2'));
  await failingAtEveryStep(h, () => renameMaterialFolderOnce(account, key(), folder.id, 'Unit 3'));
  await failingAtEveryStep(h, () => deleteMaterialFolderOnce(account, key(), folder.id));
  expect(await rows(h, 'SELECT name FROM material_folders')).toEqual([{ name: 'Unit 2' }]);
}

export async function claimScenario(h: LibraryHarness): Promise<void> {
  const file = twoPartFile();
  const visitor = as(ANON);
  const folder = await createMaterialFolderOnce(visitor, key(), 'Unit 1');
  const registerKey = key();
  const upload = { name: 'tides.pdf', bytes: file.byteLength, folderId: folder.id };
  const { id } = await registerMaterialUploadOnce(visitor, registerKey, upload);
  await receiveMaterialPart(visitor, id, 1, partOf(file, 1));

  await claimOwner(ANON, ACCOUNT, { provider: h.provider });

  await expect(receiveMaterialPart(visitor, id, 2, partOf(file, 2))).rejects.toThrow();
  expect(await readMaterialSnapshot(ANON, id)).toBeNull();
  // The upload goes on under the account, from where it was.
  const { upload: progress } = (await readMaterialSnapshot(ACCOUNT, id))!;
  expect(progress!.parts.map(({ number }) => number)).toEqual([1]);
  expect(await registerMaterialUploadOnce(account, registerKey, upload)).toMatchObject({
    id,
    duplicate: true,
  });
  await receiveMaterialPart(account, id, 2, partOf(file, 2));
  await completeMaterialUploadOnce(account, key(), id);
  const [record] = await getReadyOwnerMaterials(h.pool as never, ACCOUNT, [id]);
  expect((await readOwnerMaterialBytes(record!)).equals(file)).toBe(true);
  expect(record!.sha256).toBe(sha256(file));
  expect(await entriesOf(h)).toHaveLength(1);
}

export async function revisionScenario(h: LibraryHarness): Promise<void> {
  const id = await uploaded();
  const seq = async () => (await readMaterialSnapshot(ACCOUNT, id))!.seq;
  const started = await seq();
  await expect(processMaterialOnce(account, key(), id)).rejects.toEqual(
    refusal('ALREADY_PROCESSING'),
  );
  const claim = () =>
    claimNextOwnerMaterialExtraction(h.pool as never, {
      leaseTtlMs: 60_000,
      now: Date.now(),
      createToken: key,
    });
  const claimed = (await claim())!;
  expect(claimed.materialId).toBe(id);
  // The worker took it: a change made by no command.
  expect(await seq()).toBe(started + 1);
  const beat = () => heartbeatOwnerMaterialExtraction(h.pool as never, claimed, Date.now());
  expect(await beat()).toBe(true);
  expect(await seq()).toBe(started + 1);

  expect(await stopMaterialProcessingOnce(account, key(), id)).toMatchObject({ seq: started + 2 });
  expect(await beat()).toBe(false);
  expect(await claim()).toBeNull();
  await expect(stopMaterialProcessingOnce(account, key(), id)).rejects.toEqual(
    refusal('NOT_PROCESSING'),
  );
  expect(await processMaterialOnce(account, key(), id)).toMatchObject({ seq: started + 3 });

  // An older format's extraction stops, and starts again, in its own queue.
  await h.pool.query(
    `UPDATE owner_material SET asset_id = NULL, extraction_worker = 'w:1',
            extraction = '{"status":"extracting","origin":"home"}' WHERE id = $1`,
    [id],
  );
  await stopMaterialProcessingOnce(account, key(), id);
  expect(
    await rows(h, 'SELECT extraction, extraction_worker FROM owner_material WHERE id = $1', [id]),
  ).toEqual([{ extraction: { status: 'idle', origin: 'home' }, extraction_worker: null }]);
  await processMaterialOnce(account, key(), id);
  expect((await readMaterialSnapshot(ACCOUNT, id))!.processing).toBe('running');

  const renamed = await renameMaterialOnce(account, key(), id, ' Moon ');
  expect(await readMaterialSnapshot(ACCOUNT, id)).toMatchObject({
    seq: renamed.seq,
    name: 'Moon',
    originalName: 'tides.pdf',
  });
  // The name it has is not a change.
  expect((await renameMaterialOnce(account, key(), id, 'Moon')).seq).toBe(renamed.seq);
}

/** A generation run that waits for a material whose processing its owner stops. */
export async function stoppedWhileAwaitedScenario(h: LibraryHarness): Promise<void> {
  const id = await uploaded();
  const records = await getReadyOwnerMaterials(h.pool as never, ACCOUNT, [id]);
  const waiting = awaitOwnerMaterialExtractions(records, undefined, { pollMs: 5 });
  const ended = expect(waiting).rejects.toMatchObject({ materialId: id });
  await stopMaterialProcessingOnce(account, key(), id);
  await ended;
  // One that was stopped before is started for the run.
  const stopped = await getReadyOwnerMaterials(h.pool as never, ACCOUNT, [id]);
  const abort = new AbortController();
  const again = awaitOwnerMaterialExtractions(stopped, abort.signal, { pollMs: 5 });
  await expect
    .poll(async () => (await readMaterialSnapshot(ACCOUNT, id))!.processing)
    .toBe('pending');
  abort.abort(new Error('test over'));
  await expect(again).rejects.toThrow('test over');
  expect(await startOwnerMaterialExtractions(h.pool as never, ACCOUNT, [id], ['idle'])).toEqual([]);
}

export async function folderScenario(h: LibraryHarness): Promise<void> {
  const createKey = key();
  const folder = await createMaterialFolderOnce(account, createKey, ' Unit 1 ');
  expect(folder).toMatchObject({ seq: 1, duplicate: false });
  expect(await createMaterialFolderOnce(account, createKey, 'Unit 1')).toMatchObject({
    id: folder.id,
    duplicate: true,
  });
  const duplicate = expect.objectContaining({ kind: 'duplicate' });
  await expect(createMaterialFolderOnce(account, key(), 'unit 1')).rejects.toEqual(duplicate);
  await expect(createMaterialFolderOnce(account, key(), ' ')).rejects.toEqual(
    expect.objectContaining({ kind: 'empty' }),
  );
  const second = await createMaterialFolderOnce(account, key(), 'Unit 2');
  await expect(renameMaterialFolderOnce(account, key(), second.id, 'UNIT 1')).rejects.toEqual(
    duplicate,
  );
  expect(await renameMaterialFolderOnce(account, key(), second.id, 'Unit 3')).toMatchObject({
    seq: 2,
  });

  const id = await uploaded();
  const moved = await moveMaterialOnce(account, key(), id, second.id);
  await expect(moveMaterialOnce(account, key(), id, 'none')).rejects.toEqual(
    refusal('FOLDER_NOT_FOUND'),
  );
  // Its material stays, and changed too.
  expect(await deleteMaterialFolderOnce(account, key(), second.id)).toMatchObject({ seq: 3 });
  expect(await readMaterialSnapshot(ACCOUNT, id)).toMatchObject({
    folderId: null,
    seq: moved.seq + 1,
  });
  await expect(deleteMaterialFolderOnce(account, key(), second.id)).rejects.toEqual(
    refusal('FOLDER_NOT_FOUND'),
  );

  // A claimed folder's number goes on past both that it had.
  const visitor = as(ANON);
  const joined = await createMaterialFolderOnce(visitor, key(), 'Unit');
  await renameMaterialFolderOnce(visitor, key(), joined.id, 'Unit 1');
  await claimOwner(ANON, ACCOUNT, { provider: h.provider });
  const seqs = await readResourceRevisions(h.pool as never, ACCOUNT, 'material-folder');
  expect(seqs.get(folder.id)).toBe(3);
}

/** The bytes in an object store: uploaded before the transaction, and given back when unused. */
export async function objectStoreScenario(h: LibraryHarness): Promise<void> {
  const objects = new Map<string, Uint8Array>();
  let failWrites = false;
  const byteStore = {
    writesOutsideRegistryDatabase: true as const,
    write: async (hash: string, bytes: Uint8Array) => {
      if (failWrites) throw new Error('object store unavailable');
      objects.set(hash, bytes.slice());
    },
    read: async (hash: string) => objects.get(hash) ?? null,
    delete: async (hash: string) => void objects.delete(hash),
  };
  const quotaBytes = 40;
  const { withTransaction } = h.provider;
  const store = (on: unknown, transaction: unknown) =>
    new PgAssetStore(on as never, {
      withTransaction: transaction as never,
      byteStore: byteStore as never,
      quotaBytes,
    });
  Object.assign(h.provider, {
    assetStore: store(h.pool, withTransaction),
    assetStoreIn: (tx: unknown) => store(tx, (body: (on: unknown) => unknown) => body(tx)),
  });
  const stages = () => rows(h, 'SELECT id FROM asset_blob_stages');

  const file = Buffer.from('%PDF-1.7 twenty-four b.');
  const id = await register(file);
  await receiveMaterialPart(account, id, 1, file);
  const before = await contents(h);
  failWrites = true;
  await expect(completeMaterialUploadOnce(account, key(), id)).rejects.toThrow();
  expect(await contents(h)).toEqual(before);
  failWrites = false;
  // The file and its parts together are more than the quota; one after the other they fit.
  await completeMaterialUploadOnce(account, key(), id);
  const [record] = await getReadyOwnerMaterials(h.pool as never, ACCOUNT, [id]);
  expect((await readOwnerMaterialBytes(record!)).equals(file)).toBe(true);
  expect(await stages()).toEqual([]);

  const second = await register(file);
  await expect(receiveMaterialPart(account, second, 1, file)).rejects.toBeInstanceOf(
    AssetQuotaExceededError,
  );
  expect((await readMaterialSnapshot(ACCOUNT, second))!.upload!.parts).toEqual([]);
  expect(await stages()).toEqual([]);
}

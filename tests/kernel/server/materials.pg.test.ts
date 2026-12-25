/**
 * The `materials` resource over the Runtime's HTTP entry on PostgreSQL: a file
 * sent in parts, processed, announced and read back; what is refused; and who
 * may see what.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AssetQuotaExceededError, PgAssetStore } from '@openmaic/storage/asset/pg';
import { Value } from 'typebox/value';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  MATERIAL_PART_BYTES,
  MaterialFolderList,
  MaterialList,
  MaterialSnapshot,
} from '@/runtime/contract';
import {
  createRuntimeClient,
  readFrames,
  RuntimeApiError,
  type MaterialProcessing,
  type NotificationFrame,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';
import { startRuntime } from '@/runtime/start';
import type { DocumentExtractorProvider } from '@/lib/document/types';
import { claimOwner } from '@/lib/persistence/owner-claims';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';
import {
  AGENT_EVENT_NOTIFY_CHANNEL,
  hasAgentEventWakeupSubscriber,
} from '@/lib/server/agent-runtime/event-notify-bus';
import { configureGenerationRunHooks } from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import { runNextOwnerExtraction } from '@/lib/server/material-extraction/owner-extraction';

import { bootKernel, SERVICE_KEY, servicePrincipal, type Kernel } from './_kernel';

const NOT_FOUND = { status: 404, code: 'NOT_FOUND' };
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

let serial = 0;
/** An owner no other test uses. */
const owner = () => `user-${(serial += 1)}`;
const newKey = () => `key-${(serial += 1)}`;

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code } = error as RuntimeApiError;
  return { status, code };
}

function pdf(size: number): Buffer<ArrayBuffer> {
  const file = Buffer.from(randomBytes(size));
  file.write('%PDF-1.7\n');
  return file;
}
const partOf = (file: Buffer<ArrayBuffer>, number: number) =>
  file.subarray((number - 1) * MATERIAL_PART_BYTES, number * MATERIAL_PART_BYTES);

async function register(client: RuntimeClient, file: Buffer, more = {}) {
  const body = { name: 'Tides.pdf', bytes: file.byteLength, ...more };
  return (await client.registerMaterial({ idempotencyKey: newKey(), body })).resource.id;
}

/** A material whose file fits one part. */
async function upload(client: RuntimeClient, file = pdf(64), more = {}) {
  const id = await register(client, file, more);
  await client.putMaterialPart({ id, number: '1', body: file });
  await client.completeMaterial({ id, idempotencyKey: newKey() });
  return id;
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('materials over the Runtime entry', () => {
  let kernel: Kernel;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_materials_test');
  });
  afterAll(() => kernel?.close());

  function parserOf(id: string, extract: () => Promise<unknown>): DocumentExtractorProvider {
    const parser: Partial<DocumentExtractorProvider> = {
      id: id as never,
      displayName: 'Test document',
      version: '1',
      supportedMimeTypes: ['application/pdf'],
      capabilities: {
        text: true,
        images: true,
        tables: false,
        formulas: false,
        layout: false,
        ocr: false,
        async: false,
      },
      extract: extract as never,
    };
    return parser as DocumentExtractorProvider;
  }
  /** Run the background extraction once, with a parser that answers `extract`. */
  async function processNext(extract: () => Promise<unknown>): Promise<boolean> {
    return runNextOwnerExtraction({
      persistence: await getServerPersistenceProvider(process.env.DATABASE_URL!),
      providers: () => [parserOf('test-doc', extract)],
      configuredProviderIds: () => [],
    });
  }
  const lesson = async () => ({
    metadata: { pageCount: 1 },
    blocks: [{ id: 'b1', type: 'markdown', text: '# Tides\n\n![](images/fig-1.png)\n\nBody' }],
    assets: [
      {
        id: 'img_1',
        type: 'image',
        mimeType: 'image/png',
        data: `data:image/png;base64,${PNG.toString('base64')}`,
      },
    ],
  });

  it('is a feature', async () => {
    expect((await kernel.local.getCapabilities()).features).toContain('materials');
  });

  it('takes a file in parts across a restart, announces its processing, and gives it back', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const file = pdf(MATERIAL_PART_BYTES + 100);

    const stream = readFrames<NotificationFrame>(await client.streamNotifications({}));
    const next = async () => (await stream.next()).value as NotificationFrame;
    expect(await next()).toMatchObject({ type: 'caught_up' });
    await vi.waitFor(() =>
      expect(hasAgentEventWakeupSubscriber({ kind: 'owner-resources', ownerId })).toBe(true),
    );
    /** Reads the stream until the material is as wanted. */
    const announced = async (id: string, processing: MaterialProcessing) => {
      for (;;) {
        const frame = await next();
        if (frame.type !== 'resource_changed') continue;
        expect(frame.resource).toEqual({ type: 'material', id });
        const snapshot = await client.getMaterialSnapshot({ id });
        expect(snapshot.seq).toBeGreaterThanOrEqual(frame.resourceSeq);
        if (!snapshot.upload && snapshot.processing === processing) return snapshot;
      }
    };

    const id = await register(client, file, {
      sha256: createHash('sha256').update(file).digest('hex'),
    });
    const sent = await client.putMaterialPart({ id, number: '2', body: partOf(file, 2) });
    expect(sent).toMatchObject({ number: 2, bytes: 100 });
    expect(await refusal(client.completeMaterial({ id, idempotencyKey: newKey() }))).toEqual({
      status: 409,
      code: 'UPLOAD_INCOMPLETE',
    });

    // Another Runtime on the same database, as after a restart.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-materials-'));
    const restarted = await startRuntime({
      workers: false,
      env: {
        OPENMAIC_RUNTIME_CONNECTION_FILE: path.join(directory, 'connection.json'),
        OPENMAIC_RUNTIME_SERVICE_KEY: SERVICE_KEY,
      },
    });
    try {
      const again = createRuntimeClient({
        baseUrl: restarted.url,
        token: SERVICE_KEY,
        principal: servicePrincipal(ownerId),
      });
      const uploading = await again.getMaterialSnapshot({ id });
      expect(Value.Check(MaterialSnapshot, uploading)).toBe(true);
      expect(uploading.upload).toMatchObject({ partBytes: MATERIAL_PART_BYTES, parts: [sent] });
      expect((await again.listMaterials()).materials).toEqual([]);
      await again.putMaterialPart({ id, number: '1', body: partOf(file, 1) });
      const complete = { id, idempotencyKey: newKey() };
      const receipt = await again.completeMaterial(complete);
      expect(receipt.resource).toEqual({ type: 'material', id });
      expect(await again.completeMaterial(complete)).toEqual({ ...receipt, duplicate: true });
    } finally {
      await restarted.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
    await announced(id, 'pending');

    let parse!: () => void;
    const parsing = new Promise<void>((resolve) => (parse = resolve));
    const processed = processNext(async () => {
      await parsing;
      return lesson();
    });
    await announced(id, 'running');
    expect(await refusal(client.processMaterial({ id, idempotencyKey: newKey() }))).toEqual({
      status: 409,
      code: 'ALREADY_PROCESSING',
    });
    parse();
    expect(await processed).toBe(true);
    const done = await announced(id, 'done');
    await stream.return();
    expect(Value.Check(MaterialSnapshot, done)).toBe(true);
    // Images are stored as WebP, whatever the parser answered.
    expect(done.images).toEqual([expect.objectContaining({ mimeType: 'image/webp' })]);

    const original = await client.getMaterialContent({ id });
    expect(Object.fromEntries(original.headers)).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-length': String(file.byteLength),
      'content-disposition': `attachment; filename="Tides.pdf"; filename*=UTF-8''Tides.pdf`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    });
    expect(Buffer.from(await original.arrayBuffer()).equals(file)).toBe(true);
    const image = await client.getMaterialContent({ id: done.images[0]!.id });
    expect(image.headers.get('content-type')).toBe('image/webp');
    expect(image.headers.get('content-disposition')).toMatch(/^inline;/);
    expect((await image.arrayBuffer()).byteLength).toBe(done.images[0]!.bytes);
  });

  it('says why processing failed, wakes the owner’s streams, and stops and starts it', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const id = await upload(client);
    await client.stopMaterialProcessing({ id, idempotencyKey: newKey() });
    expect((await client.getMaterialSnapshot({ id })).processing).toBe('idle');
    expect(await refusal(client.stopMaterialProcessing({ id, idempotencyKey: newKey() }))).toEqual({
      status: 409,
      code: 'NOT_PROCESSING',
    });
    await client.processMaterial({ id, idempotencyKey: newKey() });
    const listener = await kernel.pool.connect();
    const wakeups: unknown[] = [];
    listener.on('notification', ({ payload }) => wakeups.push(JSON.parse(payload!)));
    await listener.query(`LISTEN ${AGENT_EVENT_NOTIFY_CHANNEL}`);
    await processNext(async () => {
      throw new Error('private detail of the parser');
    });
    // Once when it began and once when it ended.
    await vi.waitFor(() =>
      expect(
        wakeups.filter((wakeup) => (wakeup as { ownerId?: string }).ownerId === ownerId),
      ).toHaveLength(2),
    );
    listener.release(true);
    const failed = await client.getMaterialSnapshot({ id });
    expect(Value.Check(MaterialSnapshot, failed)).toBe(true);
    expect(failed).toMatchObject({
      processing: 'failed',
      failure: { message: expect.any(String) },
    });
    expect(JSON.stringify(failed)).not.toContain('private detail');
    // Its code is for a refusal of the host only.
    expect(failed.failure).not.toHaveProperty('errorCode');
  });

  it('gives the code and the message of a host that refuses to have a file read', async () => {
    const client = kernel.as(owner());
    const id = await upload(client);
    resetGenerationRunHooksForTests();
    configureGenerationRunHooks({
      name: 'host',
      wrapExecution: () => Promise.reject(new Error('Balance too low')),
      classifyFailure: (error) =>
        error instanceof Error && error.message === 'Balance too low'
          ? { errorCode: 'NO_BALANCE', retryable: false }
          : undefined,
    });
    try {
      await processNext(lesson);
    } finally {
      resetGenerationRunHooksForTests();
    }
    expect((await client.getMaterialSnapshot({ id })).failure).toEqual({
      errorCode: 'NO_BALANCE',
      message: 'Balance too low',
    });
  });

  it('says how much was read, and that the built-in parser stood in for the service', async () => {
    const client = kernel.as(owner());
    const id = await upload(client);
    const waiting = await client.getMaterialSnapshot({ id });
    for (const field of ['parsedLocally', 'textChars', 'pageCount']) {
      expect(waiting).not.toHaveProperty(field);
    }
    const text = 'Two pages of a lesson, read locally.';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await runNextOwnerExtraction({
      persistence: await getServerPersistenceProvider(process.env.DATABASE_URL!),
      providers: () => [
        parserOf('mineru', async () => {
          throw new Error('MinerU API error (503): private detail of the service');
        }),
        parserOf('unpdf', async () => ({
          metadata: { pageCount: 2 },
          blocks: [{ id: 'b1', type: 'markdown', text }],
          assets: [],
        })),
      ],
      services: { document: { providerId: 'mineru', origin: 'configuration' } as never },
    });
    warn.mockRestore();
    const read = { processing: 'done', parsedLocally: true, textChars: text.length, pageCount: 2 };
    const snapshot = await client.getMaterialSnapshot({ id });
    const list = await client.listMaterials();
    expect(snapshot).toMatchObject(read);
    expect(list.materials).toEqual([expect.objectContaining(read)]);
    expect(Value.Check(MaterialSnapshot, snapshot)).toBe(true);
    expect(Value.Check(MaterialList, list)).toBe(true);
    expect(JSON.stringify([snapshot, list])).not.toContain('private detail');

    // Read by the parser that was meant to read it, a material does not say so.
    const other = await upload(client);
    await processNext(lesson);
    const done = await client.getMaterialSnapshot({ id: other });
    expect(done).toMatchObject({ processing: 'done', pageCount: 1 });
    expect(done.textChars).toBeGreaterThan(0);
    expect(done).not.toHaveProperty('parsedLocally');
  });

  it('refuses what an upload may not be', async () => {
    const client = kernel.as(owner());
    const file = pdf(64);
    const start = (body: object) =>
      refusal(
        client.registerMaterial({
          idempotencyKey: newKey(),
          body: { name: 'a.pdf', bytes: 64, ...body },
        }),
      );
    expect(await start({ name: 'a.exe' })).toEqual({ status: 415, code: 'UNSUPPORTED_TYPE' });
    expect(await start({ bytes: 1024 ** 4 })).toEqual({ status: 413, code: 'INVALID_SIZE' });
    expect(await start({ folderId: 'none' })).toEqual({ status: 404, code: 'FOLDER_NOT_FOUND' });
    expect(await start({ sha256: 'x' })).toEqual({ status: 400, code: 'INVALID_REQUEST' });
    expect(await start({ name: 'a\u0000.pdf' })).toEqual({ status: 400, code: 'INVALID_REQUEST' });

    const id = await register(client, file, { sha256: '0'.repeat(64) });
    const part = (number: string, body: BodyInit) =>
      refusal(client.putMaterialPart({ id, number, body }));
    expect(await part('1', file.subarray(1))).toEqual({ status: 400, code: 'INVALID_PART' });
    expect(await part('2', file)).toEqual({ status: 400, code: 'INVALID_PART' });
    expect(await part('0', file)).toEqual(NOT_FOUND);
    await client.putMaterialPart({ id, number: '1', body: file });
    const complete = () => refusal(client.completeMaterial({ id, idempotencyKey: newKey() }));
    expect(await complete()).toEqual({ status: 409, code: 'CONTENT_MISMATCH' });
    const rename = { id, idempotencyKey: newKey(), body: { name: 'Tides' } };
    expect(await refusal(client.renameMaterial(rename))).toEqual({
      status: 409,
      code: 'UPLOAD_INCOMPLETE',
    });
    expect(await refusal(client.getMaterialContent({ id }))).toEqual(NOT_FOUND);

    // Given up: its place among the owner's materials is free again.
    const maxCount = vi.spyOn(agentRuntimeConfig, 'maxMaterialsPerOwner', 'get');
    maxCount.mockReturnValue(1);
    try {
      expect(await start({})).toEqual({ status: 429, code: 'MATERIAL_QUOTA_EXCEEDED' });
      await client.deleteMaterial({ id, idempotencyKey: newKey() });
      expect(await part('1', file)).toEqual(NOT_FOUND);
      expect(await register(client, file)).not.toBe(id);
    } finally {
      maxCount.mockRestore();
    }
  });

  it('answers 507 when the storage quota is used up', async () => {
    const client = kernel.as(owner());
    const id = await register(client, pdf(64));
    const full = vi.spyOn(PgAssetStore.prototype, 'put');
    full.mockRejectedValue(new AssetQuotaExceededError());
    try {
      expect(await refusal(client.putMaterialPart({ id, number: '1', body: pdf(64) }))).toEqual({
        status: 507,
        code: 'ASSET_QUOTA_EXCEEDED',
      });
    } finally {
      full.mockRestore();
    }
  });

  it('answers 507 too when the refusal comes from another copy of the storage package', async () => {
    // Under the web server the asset store can come from a second copy of
    // `@openmaic/storage`, and an error of that copy's class fails
    // `instanceof` here. Its code still names it (#2634).
    const client = kernel.as(owner());
    const id = await register(client, pdf(64));
    const full = vi.spyOn(PgAssetStore.prototype, 'put');
    full.mockRejectedValue(
      Object.assign(new Error('@openmaic/storage: asset quota exceeded for this principal'), {
        code: 'ASSET_QUOTA_EXCEEDED',
      }),
    );
    try {
      expect(await refusal(client.putMaterialPart({ id, number: '1', body: pdf(64) }))).toEqual({
        status: 507,
        code: 'ASSET_QUOTA_EXCEEDED',
      });
    } finally {
      full.mockRestore();
    }
  });

  it('answers the same 404 for a missing material and another owner’s, whatever is asked', async () => {
    const theirs = kernel.as(owner());
    const mine = kernel.as(owner());
    const material = await upload(theirs);
    const folder = await theirs.createMaterialFolder({
      idempotencyKey: newKey(),
      body: { name: 'Theirs' },
    });
    const answers = async (id: string, folderId: string) => {
      const command = { id, idempotencyKey: newKey() };
      const onFolder = { id: folderId, idempotencyKey: newKey() };
      const calls = [
        () => mine.getMaterialSnapshot({ id }),
        () => mine.getMaterialContent({ id }),
        () => mine.putMaterialPart({ id, number: '1', body: pdf(64) }),
        () => mine.completeMaterial(command),
        () => mine.renameMaterial({ ...command, body: { name: 'Mine' } }),
        () => mine.moveMaterial({ ...command, body: { folderId: null } }),
        () => mine.processMaterial(command),
        () => mine.stopMaterialProcessing(command),
        () => mine.deleteMaterial(command),
        () => mine.renameMaterialFolder({ ...onFolder, body: { name: 'Mine' } }),
        () => mine.deleteMaterialFolder(onFolder),
      ];
      const errors = [];
      for (const call of calls) {
        const error = (await call().catch((caught: unknown) => caught)) as RuntimeApiError;
        errors.push([error.status, error.code, error.message]);
      }
      return errors;
    };
    const missing = await answers('material-that-never-was', 'folder-that-never-was');
    expect(new Set(missing.map(String))).toEqual(new Set(['404,NOT_FOUND,Not found']));
    expect(await answers(material, folder.resource.id)).toEqual(missing);
    expect(await mine.listMaterials()).toMatchObject({ materials: [], limits: { usedCount: 0 } });
    expect((await theirs.getMaterialSnapshot({ id: material })).name).toBe('Tides.pdf');
    // Nothing PostgreSQL cannot hold reaches it.
    expect(await refusal(mine.getMaterialSnapshot({ id: 'a\u0000b' }))).toEqual(NOT_FOUND);
    expect(await refusal(mine.listMaterials({ query: 'a\u0000b' }))).toEqual({
      status: 400,
      code: 'INVALID_REQUEST',
    });
  });

  it('lists the library in pages, by folder and by text, with its limits', async () => {
    const client = kernel.as(owner());
    const folder = await client.createMaterialFolder({
      idempotencyKey: newKey(),
      body: { name: 'Unit 1' },
    });
    const folderId = folder.resource.id;
    const ids = [];
    for (const [name, more] of [
      ['One.pdf', {}],
      ['Two.pdf', { folderId }],
      ['Three.pdf', {}],
    ] as const) {
      ids.unshift(await upload(client, pdf(64), { name, ...more }));
      // Listed by the millisecond they were registered in.
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const listed = async (query: object = {}) =>
      (await client.listMaterials(query)).materials.map(({ id }) => id);

    const first = await client.listMaterials({ limit: 2 });
    expect(Value.Check(MaterialList, first)).toBe(true);
    expect(first.materials.map(({ id }) => id)).toEqual(ids.slice(0, 2));
    expect(first.limits).toMatchObject({ usedCount: 3, usedBytes: 3 * 64 });
    const last = await client.listMaterials({ limit: 2, cursor: first.nextCursor });
    expect(last.materials.map(({ id }) => id)).toEqual(ids.slice(2));
    expect(last.nextCursor).toBeUndefined();
    expect(await listed({ folderId })).toEqual([ids[1]]);
    expect(await listed({ folderId: 'unfiled' })).toEqual([ids[0], ids[2]]);
    expect(await listed({ query: ' three ' })).toEqual([ids[0]]);

    await client.renameMaterial({
      id: ids[0]!,
      idempotencyKey: newKey(),
      body: { name: 'Moon' },
    });
    await client.moveMaterial({ id: ids[0]!, idempotencyKey: newKey(), body: { folderId } });
    const moon = await client.getMaterialSnapshot({ id: ids[0]! });
    expect(moon).toMatchObject({ name: 'Moon', originalName: 'Three.pdf', folderId });
    expect((await client.listMaterials({ query: 'moon' })).materials[0]!.seq).toBe(moon.seq);
    const { headers } = await client.getMaterialContent({ id: ids[0]! });
    expect(headers.get('content-disposition')).toContain('"Moon.pdf"');
  });

  it('files materials in folders of their own', async () => {
    const client = kernel.as(owner());
    const create = (name: string) =>
      client.createMaterialFolder({ idempotencyKey: newKey(), body: { name } });
    const unit = await create('Unit 1');
    expect(unit.resource.type).toBe('material-folder');
    const { id } = unit.resource;
    expect(await refusal(create('unit 1'))).toEqual({
      status: 409,
      code: 'FOLDER_NAME_DUPLICATE',
    });
    expect(await refusal(create(' '))).toEqual({ status: 400, code: 'FOLDER_NAME_EMPTY' });
    const material = await upload(client, pdf(64), { folderId: id });
    const renamed = await client.renameMaterialFolder({
      id,
      idempotencyKey: newKey(),
      body: { name: 'Unit 2' },
    });
    const list = await client.listMaterialFolders();
    expect(Value.Check(MaterialFolderList, list)).toBe(true);
    expect(list.folders).toEqual([
      expect.objectContaining({ id, name: 'Unit 2', seq: renamed.seq, materialCount: 1 }),
    ]);
    expect((await client.listFolders()).folders).toEqual([]);
    await client.deleteMaterialFolder({ id, idempotencyKey: newKey() });
    expect((await client.listMaterialFolders()).folders).toEqual([]);
    expect((await client.getMaterialSnapshot({ id: material })).folderId).toBeNull();
  });

  it('names a deleted material and folder once more, and none the owner had before', async () => {
    const ownerId = owner();
    const client = kernel.as(ownerId);
    const backlog = async (afterSeq?: number) => {
      const changes: string[] = [];
      for await (const frame of readFrames<NotificationFrame>(
        await client.streamNotifications({ afterSeq }),
      )) {
        if (frame.type === 'resource_changed') changes.push(frame.resource.id);
        if (frame.type === 'caught_up') return { changes, cursor: frame.seq };
      }
      throw new Error('The stream ended');
    };
    const id = await upload(client);
    const folder = await client.createMaterialFolder({
      idempotencyKey: newKey(),
      body: { name: 'Unit' },
    });
    const { changes, cursor } = await backlog();
    expect(changes).toEqual([]);
    await client.deleteMaterial({ id, idempotencyKey: newKey() });
    await client.deleteMaterialFolder({ id: folder.resource.id, idempotencyKey: newKey() });
    const after = await backlog(cursor);
    expect(after.changes.sort()).toEqual([id, folder.resource.id].sort());
    expect((await backlog(after.cursor)).changes).toEqual([]);
  });

  it('keeps an upload going after its owner was claimed, for the account only', async () => {
    const anonymous = `anon:${crypto.randomUUID()}`;
    const account = owner();
    const file = pdf(64);
    const guest = kernel.as(anonymous);
    const id = await register(guest, file);
    await claimOwner(anonymous, account, { toKind: 'user' });
    expect(await refusal(guest.putMaterialPart({ id, number: '1', body: file }))).toEqual(
      NOT_FOUND,
    );
    expect(await refusal(guest.completeMaterial({ id, idempotencyKey: newKey() }))).toEqual({
      status: 403,
      code: 'OWNER_RETIRED',
    });
    const signedIn = kernel.as(account);
    await signedIn.putMaterialPart({ id, number: '1', body: file });
    await signedIn.completeMaterial({ id, idempotencyKey: newKey() });
    expect((await signedIn.listMaterials()).materials.map((item) => item.id)).toEqual([id]);
  });
});

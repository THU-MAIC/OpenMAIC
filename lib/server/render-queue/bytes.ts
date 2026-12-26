/**
 * Where a render job's archive and MP4 are kept: 8 MiB parts in the job's own
 * namespace of the configured asset byte store, each under its content hash,
 * with the list of parts on the job row. The layout of sandbox checkpoints
 * (`lib/server/sandbox/checkpoint-storage.ts`): one part in memory at a time,
 * and the same code whether the bytes land in S3, a host's object store, or
 * PostgreSQL (`asset_prefixed_bytes`).
 */
import { createHash } from 'node:crypto';
import type { AssetByteStore } from '@openmaic/storage/asset/pg';

import { resolveConfiguredAssetByteStore } from '@/lib/persistence/asset-byte-store';
import { RENDER_PART_BYTES } from '@/runtime/contract/schema/imports';

import {
  readRenderJobOutputParts,
  renderQueuePersistence,
  resetRenderJobOutput,
  type Queryable,
  type RenderJobLease,
  type RenderJobPart,
} from './store';

type Hash = Parameters<AssetByteStore['write']>[0];

/** The byte store has no isolated namespaces (a host store without `withPrefix`). */
export class RenderQueueStorageUnavailableError extends Error {
  constructor() {
    super(
      'The durable render queue needs an asset byte store with isolated-prefix support (withPrefix).',
    );
    this.name = 'RenderQueueStorageUnavailableError';
  }
}

/** A stored part is missing or does not match its recorded hash or size. */
export class RenderPartCorruptError extends Error {
  constructor() {
    super('A stored render part is missing or does not match its checksum');
    this.name = 'RenderPartCorruptError';
  }
}

export type RenderPartKind = 'input' | 'output';

/** Whether the byte store can hold the queue's namespaces. */
export async function hasRenderQueueStorage(): Promise<boolean> {
  const { pool } = await renderQueuePersistence();
  const base = await resolveConfiguredAssetByteStore(pool);
  return typeof base.withPrefix === 'function';
}

/**
 * The namespace of one kind of a job's parts.
 *
 * Parts are deleted only from the PostgreSQL byte layer, where every export
 * would otherwise grow the database. An object store (`writesOutsideRegistryDatabase`)
 * keeps them: its `delete` here does nothing, and the bucket's own lifecycle
 * decides. Pass a transaction as `queryable` to delete PostgreSQL parts in it.
 */
export async function renderJobBytes(
  queryable: Parameters<typeof resolveConfiguredAssetByteStore>[0],
  jobId: string,
  kind: RenderPartKind,
): Promise<AssetByteStore> {
  const base = await resolveConfiguredAssetByteStore(queryable);
  if (typeof base.withPrefix !== 'function') throw new RenderQueueStorageUnavailableError();
  const store = base.withPrefix(`render-jobs/${jobId}/${kind}/`);
  if (base.writesOutsideRegistryDatabase !== true) return store;
  return {
    write: (hash, bytes, options) => store.write(hash, bytes, options),
    read: (hash) => store.read(hash),
    delete: async () => undefined,
  };
}

function hashOf(bytes: Uint8Array): Hash {
  return `sha256-${createHash('sha256').update(bytes).digest('hex')}` as Hash;
}

/** The record of a part that holds `bytes`. */
export function renderPartOf(bytes: Uint8Array): RenderJobPart {
  return { hash: hashOf(bytes), bytes: bytes.byteLength };
}

/**
 * Store one part while `record` lists it on the row. `record` runs its
 * transaction and calls `store` in it:
 *
 * - in PostgreSQL that writes the bytes, so a part is listed exactly when they
 *   are stored, and the sweep, which takes parts under the row lock, can never
 *   miss one;
 * - to an object store they were written before, so a listed part is always
 *   there and no transaction stays open meanwhile. One that is written but not
 *   listed stays, as all of them do there (see {@link renderJobBytes}).
 */
export async function storeRenderPart<T>(
  jobId: string,
  kind: RenderPartKind,
  part: RenderJobPart,
  bytes: Uint8Array,
  record: (store: (tx: Queryable) => Promise<void>) => Promise<T>,
): Promise<T> {
  const { pool } = await renderQueuePersistence();
  const write = async (db: Parameters<typeof renderJobBytes>[0]) => {
    await (await renderJobBytes(db, jobId, kind)).write(part.hash as Hash, bytes);
  };
  const base = await resolveConfiguredAssetByteStore(pool);
  if (base.writesOutsideRegistryDatabase !== true) return record(write);
  await write(pool);
  return record(async () => undefined);
}

/** Cut a stream into parts of {@link RENDER_PART_BYTES}, the last one shorter. */
async function* parts(source: AsyncIterable<Uint8Array>) {
  let pending = Buffer.alloc(RENDER_PART_BYTES);
  let used = 0;
  for await (const bytes of source) {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const n = Math.min(RENDER_PART_BYTES - used, bytes.byteLength - offset);
      pending.set(bytes.subarray(offset, offset + n), used);
      used += n;
      offset += n;
      if (used === RENDER_PART_BYTES) {
        yield pending;
        pending = Buffer.alloc(RENDER_PART_BYTES);
        used = 0;
      }
    }
  }
  if (used) yield pending.subarray(0, used);
}

/** The app's own byte store or database failed while storing a part. */
export class RenderPartStoreError extends Error {
  constructor(cause: unknown) {
    super('Storing a render part failed', { cause });
    this.name = 'RenderPartStoreError';
  }
}

/**
 * Store `source` as the job's parts. `record` lists each on the
 * row, and answers false once the job may no longer take parts.
 *
 * Failures of the app's own storage are thrown as {@link RenderPartStoreError};
 * a failure reading `source` is thrown as it is. Answers the total size, or
 * null when the job stopped taking parts.
 */
export async function writeRenderParts(
  jobId: string,
  source: AsyncIterable<Uint8Array>,
  record: (part: RenderJobPart, totalBytes: number, queryable: Queryable) => Promise<boolean>,
  kind: RenderPartKind = 'output',
): Promise<number | null> {
  let total = 0;
  for await (const chunk of parts(source)) {
    total += chunk.byteLength;
    const part = renderPartOf(chunk);
    let kept: boolean;
    try {
      const { withTransaction } = await renderQueuePersistence();
      kept = await storeRenderPart(jobId, kind, part, chunk, (store) =>
        withTransaction(async (tx) => {
          if (!(await record(part, total, tx))) return false;
          await store(tx);
          return true;
        }),
      );
    } catch (error) {
      throw new RenderPartStoreError(error);
    }
    if (!kept) return null;
  }
  return total;
}

/**
 * Delete the output an earlier, interrupted attempt stored, with the list of
 * its parts, in one transaction. False once the lease or job is gone.
 */
export async function clearRenderOutput(lease: RenderJobLease): Promise<boolean> {
  const { withTransaction } = await renderQueuePersistence();
  return withTransaction(async (tx) => {
    const stored = await readRenderJobOutputParts(lease, tx);
    if (stored === null) return false;
    if (stored.length === 0) return true;
    await deleteRenderParts(await renderJobBytes(tx, lease.jobId, 'output'), stored);
    return resetRenderJobOutput(lease, tx);
  });
}

/** Read one part back, checked against its recorded hash and size. */
export async function readRenderPart(
  store: AssetByteStore,
  part: RenderJobPart,
): Promise<Uint8Array> {
  if (!/^sha256-[a-f0-9]{64}$/.test(part.hash)) throw new RenderPartCorruptError();
  const data = await store.read(part.hash as Hash);
  if (!data || data.byteLength !== part.bytes || hashOf(data) !== part.hash) {
    throw new RenderPartCorruptError();
  }
  return data;
}

/** Read the parts back in order. */
export async function* readRenderParts(
  store: AssetByteStore,
  recorded: readonly RenderJobPart[],
): AsyncGenerator<Uint8Array> {
  for (const part of recorded) yield await readRenderPart(store, part);
}

/** Read the bytes of a range: only the parts it touches. */
export async function* readRenderRange(
  store: AssetByteStore,
  recorded: readonly RenderJobPart[],
  { start, end }: { start: number; end: number },
): AsyncGenerator<Uint8Array> {
  let offset = 0;
  for (const part of recorded) {
    const from = Math.max(start - offset, 0);
    const to = Math.min(end - offset, part.bytes);
    offset += part.bytes;
    if (from < to) yield (await readRenderPart(store, part)).subarray(from, to);
  }
}

/** Delete the parts (idempotent: a part already gone is fine). */
export async function deleteRenderParts(
  store: AssetByteStore,
  recorded: readonly RenderJobPart[],
): Promise<void> {
  for (const hash of new Set(recorded.map((part) => part.hash))) {
    if (!/^sha256-[a-f0-9]{64}$/.test(hash)) continue;
    await store.delete(hash as Hash);
  }
}

/**
 * A request body over the parts, read one at a time, with `frame` around them.
 * `onError` sees why the stream failed (a fetch consuming it reports only
 * that its body broke); `onEnd` runs once the reader took the last byte.
 */
export function renderPartsBody(
  store: AssetByteStore,
  recorded: readonly RenderJobPart[],
  frame: { head: string; tail: string },
  onError: (error: unknown) => void,
  onEnd: () => void,
): ReadableStream<Uint8Array> {
  async function* framed(): AsyncGenerator<Uint8Array> {
    if (frame.head) yield Buffer.from(frame.head);
    yield* readRenderParts(store, recorded);
    if (frame.tail) yield Buffer.from(frame.tail);
  }
  const iterator = framed();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) {
          onEnd();
          controller.close();
        } else controller.enqueue(next.value);
      } catch (error) {
        onError(error);
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return(undefined);
    },
  });
}

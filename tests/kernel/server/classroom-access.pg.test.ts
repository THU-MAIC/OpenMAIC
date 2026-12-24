/**
 * The course read access of a classroom stream on PostgreSQL: one check, and
 * a guard around the real `followFrames` that stops on a refusal, a failure or
 * a timeout, at the refresh deadline even while the stream is silent.
 */
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DocumentNotFoundError } from '@openmaic/storage';

import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { followFrames } from '@/lib/server/generation/run/stream';
import {
  configurePersistenceHooks,
  resetPersistenceHooksForTests,
} from '@/lib/server/persistence-hooks/registry';
import { ClassroomAccessError, classroomAccess } from '@/runtime/handlers/classroom-access';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';

vi.mock('@/lib/server/agent-runtime/event-notify-bus', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  subscribeAgentEventWakeup: () => () => {},
}));

const url = process.env.PG_CONTRACT_URL;
const schema = 'access_' + randomUUID().replaceAll('-', '');
const student = {
  ownerId: 'user:student',
  kind: 'user' as const,
  channel: 'web',
  roles: new Set<string>(),
  assurance: 'verified' as const,
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FAST = { timeoutMs: 200, recheckMs: 50 };

describe.skipIf(!url)('classroom access', () => {
  let admin: Pool, db: Pool;
  // The host library: lists the course, unlists it, fails, or never answers.
  let host: 'ok' | 'revoked' | 'down' | 'hang' = 'ok';
  let listed = '';
  let calls = 0;
  const list = async () => {
    calls++;
    if (host === 'down') throw new Error('secret host detail');
    if (host === 'hang') await new Promise(() => {});
    return host === 'ok' ? [listed] : [];
  };

  beforeAll(async () => {
    vi.stubEnv('ASSET_S3_BUCKET', '');
    configurePersistenceHooks({ name: 'access', library: { name: 'shared', list } });
    admin = new Pool({ connectionString: url });
    await admin.query('CREATE SCHEMA ' + schema);
    db = new Pool({ connectionString: url, options: '-c search_path=' + schema });
    await getServerPersistenceProvider(schema, () => db);
  });
  afterAll(async () => {
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
    resetPersistenceHooksForTests();
    vi.unstubAllEnvs();
  });

  const course = async () => {
    listed = randomUUID();
    calls = 0;
    host = 'ok';
    await storeFor(db, 'user:author').saveDocument(courseDocument(listed));
    return listed;
  };

  /** Numbered frames up to `total` over the real followFrames; counts its reads. */
  function follow(id: string, total: number, options: Partial<typeof FAST> = FAST) {
    const outer = new AbortController();
    const access = classroomAccess(db, student, id, outer.signal, options);
    const reads = { n: 0 };
    let cursor = 0;
    const frames = followFrames<number>(
      async (write) => {
        reads.n++;
        while (cursor < total && write(cursor + 1)) cursor++;
      },
      { wakeup: { kind: 'session', sessionId: id }, pollIntervalMs: 20, signal: access.signal },
    );
    return { access, frames: access.guard(frames), reads, outer };
  }

  it('check keeps the refusal and hides a failure or a timeout', async () => {
    const id = await course();
    const { check } = classroomAccess(db, student, id, new AbortController().signal, FAST);
    await expect(check()).resolves.toBeUndefined();
    host = 'revoked';
    await expect(check()).rejects.toBeInstanceOf(DocumentNotFoundError);
    host = 'down';
    const down = await check().catch((e: unknown) => e);
    expect(down).toMatchObject({ code: 'ACCESS_CHECK_FAILED' });
    expect(String((down as Error).message)).not.toContain('secret');
    host = 'hang';
    const t = performance.now();
    await expect(check()).rejects.toMatchObject({ code: 'ACCESS_CHECK_TIMEOUT' });
    expect(performance.now() - t).toBeLessThan(1_000);
    const other = classroomAccess(
      db,
      { ...student, ownerId: 'user:other' },
      id,
      new AbortController().signal,
      FAST,
    );
    host = 'ok';
    listed = 'not-this-course';
    await expect(other.check()).rejects.toBeInstanceOf(DocumentNotFoundError);
  });

  it('shares the opening check across two batches and blocks the first frame at five seconds', async () => {
    const id = await course();
    const { access, frames, reads } = follow(id, 1200, {});
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      await access.check();
      host = 'revoked';
      vi.advanceTimersByTime(4999);
      for (let i = 1; i <= 600; i++) {
        expect((await frames.next()).value).toBe(i);
      }
      expect(reads.n).toBe(2);
      expect(calls).toBe(1);
      vi.advanceTimersByTime(1);
      await expect(frames.next()).rejects.toBeInstanceOf(DocumentNotFoundError);
      expect(calls).toBe(2);
      expect(access.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
      await frames.return(undefined);
    }
    const n = reads.n;
    await sleep(100);
    expect(reads.n).toBe(n);
  });

  it.each([
    ['revoked', DocumentNotFoundError],
    ['down', ClassroomAccessError],
    ['hang', ClassroomAccessError],
  ] as const)('a silent stream ends when the host turns %s', async (state, kind) => {
    const id = await course();
    const { access, frames } = follow(id, 3);
    const seen: number[] = [];
    const t = { at: 0 };
    setTimeout(() => {
      host = state;
      t.at = performance.now();
    }, 150);
    const error = await (async () => {
      for await (const f of frames) seen.push(f);
    })().catch((e: unknown) => e);
    expect(seen).toEqual([1, 2, 3]);
    expect(error).toBeInstanceOf(kind);
    if (state === 'hang') expect(error).toMatchObject({ code: 'ACCESS_CHECK_TIMEOUT' });
    expect(access.signal.aborted).toBe(true);
    expect(performance.now() - t.at).toBeLessThan(FAST.timeoutMs + FAST.recheckMs + 300);
  });

  it('the client leaving ends the stream quietly', async () => {
    const id = await course();
    const { access, frames, outer } = follow(id, 2);
    setTimeout(() => outer.abort(), 100);
    const seen: number[] = [];
    for await (const f of frames) seen.push(f);
    expect(seen).toEqual([1, 2]);
    expect(access.signal.aborted).toBe(true);
  });
});

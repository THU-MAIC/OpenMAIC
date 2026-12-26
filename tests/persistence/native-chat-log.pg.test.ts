import { randomUUID } from 'node:crypto';

import { RuntimeAppendConflictError } from '@openmaic/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { handlePersistenceRequest } from '@/app/api/persistence/[...path]/route';
import { bindLegacyImport, LEGACY_IMPORT_HEADER } from '@/lib/persistence/legacy-import-bindings';
import {
  NATIVE_CHAT_KIND,
  NATIVE_CHAT_PREFIX,
  readNativeChatPage,
} from '@/lib/persistence/native-chat-log';
import {
  getServerPersistenceProvider,
  type ServerPersistenceProvider,
} from '@/lib/persistence/server-provider';
import { deleteCourseAs, saveCourseAs } from '../helpers/owner-courses';

const contractUrl = process.env.PG_CONTRACT_URL;
const schema = `native_chat_test_${randomUUID().replaceAll('-', '')}`;
const now = 1_800_000_000_000;
const iso = new Date(now).toISOString();
const nativeId = () => NATIVE_CHAT_PREFIX + randomUUID();
const sessions = '/runtime/sessions';
const pathFor = (id: string) => `${sessions}/${encodeURIComponent(id)}`;

function page(throughSeq: number | null, ...seqs: number[]) {
  return { throughSeq, records: seqs.map((seq) => ({ seq })) };
}

function record(sessionId: string, content = 'private') {
  return { id: 'message', sessionId, createdAt: iso, payload: { role: 'user', content } };
}

describe.skipIf(!contractUrl)('Native chat log on PostgreSQL', () => {
  let admin: Pool;
  let pool: Pool;
  let store: ServerPersistenceProvider['runtimeStore'];
  let stageId: string;
  let learnerKey: string;
  let sessionId: string;

  beforeAll(async () => {
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: contractUrl, options: `-c search_path=${schema}` });
    const url = new URL(contractUrl!);
    url.searchParams.set('application_name', schema);
    vi.stubEnv('DATABASE_URL', url.href);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    vi.stubEnv('OWNER_SINGLE_USER_ID', '');
    vi.stubEnv('OWNER_CLAIM_TRIGGER', '');
    store = (await getServerPersistenceProvider(url.href, () => pool)).runtimeStore;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  function call(
    path: string,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    return handlePersistenceRequest(
      new Request(`http://localhost/api/persistence${path}`, {
        method,
        headers: {
          cookie: `anonymous_id=${learnerKey.slice('anon:'.length)}`,
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      { poolFactory: () => pool },
    );
  }

  const owner = () => ({ cookie: `anonymous_id=${learnerKey.slice('anon:'.length)}` });

  function session(id: string, kind = 'chat') {
    return {
      id,
      kind,
      stageId,
      learnerKey,
      status: 'active' as const,
      createdAt: iso,
      updatedAt: iso,
    };
  }

  beforeEach(async () => {
    vi.stubEnv('OWNER_SINGLE_USER', '');
    stageId = randomUUID();
    learnerKey = `anon:${randomUUID()}`;
    sessionId = nativeId();
    await saveCourseAs(owner(), {
      stage: { id: stageId, name: stageId, createdAt: now, updatedAt: now },
      scenes: [],
      outline: {
        outlines: [],
        requirement: stageId,
        generationComplete: false,
        createdAt: now,
        updatedAt: now,
      },
    });
    await store.createSession(session(sessionId, NATIVE_CHAT_KIND));
  });

  const partition = (key = learnerKey) =>
    `/runtime/stages/${stageId}/learners/${encodeURIComponent(key)}`;
  const cursor = () => ({ stageId, learnerKey, sessionId, afterSeq: null, limit: 2 });
  const read = (options: Partial<Parameters<typeof readNativeChatPage>[1]> = {}) =>
    readNativeChatPage(pool, { ...cursor(), ...options });

  it('refuses reserved creates uniformly, including a bound browser import', async () => {
    const browserId = 'a'.repeat(32);
    await bindLegacyImport(pool, browserId, learnerKey);
    for (const init of [
      session(sessionId),
      session(nativeId()),
      session(NATIVE_CHAT_PREFIX + 'legacy'),
      session('ordinary', NATIVE_CHAT_KIND),
    ]) {
      for (const headers of [undefined, { [LEGACY_IMPORT_HEADER]: browserId }]) {
        const response = await call(sessions, 'POST', init, headers);
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: { code: 'SESSION_ALREADY_EXISTS' } });
      }
    }
    expect(await store.listSessions(stageId, learnerKey)).toMatchObject([{ id: sessionId }]);
  });

  it('leaves quiz attempts to the Runtime, except for a bound browser import', async () => {
    const browserId = 'b'.repeat(32);
    await bindLegacyImport(pool, browserId, learnerKey);
    const importing = { [LEGACY_IMPORT_HEADER]: browserId };
    const id = `quiz-attempt:${randomUUID()}`;
    const init = session(id, 'quizAttempt');
    const graded = {
      ...record(id),
      sceneId: 'quiz-1',
      payload: { payloadVersion: 1, phase: 'reviewed', answers: {}, results: [] },
    };

    expect((await call(sessions, 'POST', init)).status).toBe(409);
    expect(await store.getSession(id)).toBeUndefined();

    expect((await call(sessions, 'POST', init, importing)).status).toBe(201);
    // A page of an earlier version goes on with an attempt that is there.
    for (const response of [
      await call(`${pathFor(id)}/records`, 'POST', graded),
      await call(`${pathFor(id)}/status`, 'PATCH', { status: 'completed', updatedAt: iso }),
      await call(pathFor(id)),
    ]) {
      expect(response.status).toBe(404);
    }
    expect(await (await call(`${partition()}/sessions`)).json()).toEqual([]);
    expect(await store.listRecords(id)).toEqual([]);

    const imported = await call(`${pathFor(id)}/records`, 'POST', graded, importing);
    expect(imported.status).toBe(201);
    expect(await store.listRecords(id)).toHaveLength(1);
  });

  it('hides either reserved name on every generic session path and keeps V1 usable', async () => {
    const kindOnly = await store.createSession(session('kind-only', NATIVE_CHAT_KIND));
    const idOnly = await store.createSession(session(nativeId()));
    const scope = `${stageId}:${encodeURIComponent(learnerKey)}`;
    const v1 = `chat:${scope}:v1`;
    const marker = `chat-restore-marker:${scope}:old`;
    expect((await call(sessions, 'POST', session(v1))).status).toBe(201);
    expect((await call(`${pathFor(v1)}/records`, 'POST', record(v1, 'old'))).status).toBe(201);
    expect(await (await call(`${pathFor(v1)}/records`)).json()).toEqual([
      { ...record(v1, 'old'), seq: 0 },
    ]);
    await store.createSession(session(marker));
    await store.appendRecord({
      ...record(marker),
      payload: {
        role: 'system',
        content: '',
        kind: 'chat_restore_marker',
        runtimeSessionIds: [sessionId],
      },
    });
    await store.setSessionStatus(marker, 'completed', iso);
    const [markerRecord] = await (await call(`${pathFor(marker)}/records`)).json();
    const [target] = markerRecord.payload.runtimeSessionIds;
    expect(target).toBe(sessionId);
    const listed = await (await call(`${partition()}/sessions`)).json();
    expect(listed.map(({ id }: { id: string }) => id).sort()).toEqual([v1, marker].sort());
    for (const id of [target, kindOnly.id, idOnly.id]) {
      const original = await store.appendRecord(record(id));
      const path = pathFor(id);
      for (const response of [
        await call(path),
        await call(`${path}/records`),
        await call(`${path}/records`, 'POST', { ...record(id, 'new'), expectedLastSeq: 0 }),
        await call(`${path}/status`, 'PATCH', { status: 'completed', updatedAt: iso }),
      ]) {
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({
          error: { code: 'SESSION_NOT_FOUND', message: expect.any(String) },
        });
      }
      expect((await call(path, 'DELETE')).status).toBe(204);
      expect(await store.getSession(id)).toMatchObject({ status: 'active' });
      expect(await store.listRecords(id)).toEqual([original]);
    }
    expect((await call(pathFor(v1), 'DELETE')).status).toBe(204);
    expect(await store.getSession(v1)).toBeUndefined();
    expect(await read({ sessionId: idOnly.id })).toBeUndefined();
    expect(await read({ sessionId: kindOnly.id })).toBeUndefined();
  });

  it('clears only ordinary rows in the requested partition, even after course deletion', async () => {
    const idOnly = nativeId();
    await store.createSession(session(idOnly));
    await store.createSession(session('only-kind', NATIVE_CHAT_KIND));
    await store.createSession({ ...session('other-course'), stageId: 'elsewhere' });
    await store.createSession({ ...session('other-owner'), learnerKey: 'bob' });
    await store.createSession(session('old'));
    await store.createSession(session('board', 'whiteboard'));
    await store.createSession(session('broken'));
    await pool.query("UPDATE runtime_sessions SET data = '{}' WHERE id = 'broken'");
    const original = await store.appendRecord(record(sessionId));
    for (const path of [partition('bob'), `/runtime/stages/${stageId}`, '/runtime']) {
      expect((await call(path, 'DELETE')).status).toBe(403);
    }
    const concurrent = nativeId();
    const [cleared] = await Promise.all([
      call(partition(), 'DELETE'),
      store.createSession(session(concurrent, NATIVE_CHAT_KIND)),
    ]);
    expect(cleared.status).toBe(204);
    const keep = [sessionId, idOnly, 'only-kind', 'other-course', 'other-owner', concurrent].sort();
    const ids = async () => {
      const { rows } = await pool.query(
        'SELECT id FROM runtime_sessions WHERE learner_key = $1 OR stage_id = $2',
        [learnerKey, stageId],
      );
      return rows.map((row) => row.id).sort();
    };
    expect(await ids()).toEqual(keep);
    await store.createSession(session('later'));
    await deleteCourseAs(owner(), stageId);
    expect((await call(partition(), 'DELETE')).status).toBe(204);
    expect(await ids()).toEqual(keep);
    expect(await store.listRecords(sessionId)).toEqual([original]);
  });

  async function append(count: number) {
    for (let i = 0; i < count; i++) await store.appendRecord(record(sessionId));
  }

  it('freezes an inclusive tail and reads strictly after the cursor, including zero', async () => {
    expect(await read()).toEqual({ records: [], throughSeq: null });
    await append(1);
    expect(await read()).toMatchObject(page(0, 0));
    await append(4);
    expect(await read({ throughSeq: 0 })).toMatchObject(page(0, 0));
    const first = await read();
    expect(first).toMatchObject(page(4, 0, 1));
    await append(1);
    const throughSeq = 4;
    expect(await read({ throughSeq })).toEqual(first);
    expect(await read({ throughSeq, afterSeq: 1 })).toMatchObject(page(4, 2, 3));
    expect(await read({ throughSeq, afterSeq: 3 })).toMatchObject(page(4, 4));
    expect(await read({ afterSeq: throughSeq })).toMatchObject(page(5, 5));
  });

  it('rejects invalid bounds, gaps and a lost tail instead of reporting the end', async () => {
    await append(3);
    for (const limit of [0, 65, 1.5, undefined]) await expect(read({ limit })).rejects.toThrow();
    for (const value of [-1, 0.5, 3, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(read({ afterSeq: value })).rejects.toThrow();
      await expect(read({ throughSeq: value })).rejects.toThrow();
    }
    await expect(read({ throughSeq: 0, afterSeq: 1 })).rejects.toThrow();
    await pool.query('DELETE FROM runtime_records WHERE session_id = $1 AND seq = 1', [sessionId]);
    await expect(read()).rejects.toThrow();
    await pool.query('DELETE FROM runtime_records WHERE session_id = $1 AND seq = 2', [sessionId]);
    await expect(read({ afterSeq: 0, throughSeq: 2 })).rejects.toThrow();
  });

  it('rejects inconsistent or unsupported stored data', async () => {
    await append(1);
    for (const delta of [{ sessionId: 'other' }, { seq: 5 }, { createdAt: 'invalid' }]) {
      await pool.query('UPDATE runtime_records SET data = $2 WHERE session_id = $1', [
        sessionId,
        { ...record(sessionId), seq: 0, ...delta },
      ]);
      await expect(read()).rejects.toThrow();
    }
    await pool.query('DELETE FROM runtime_records WHERE session_id = $1', [sessionId]);
    const original = await store.getSession(sessionId);
    for (const delta of [
      { learnerKey: 'bob' },
      { stageId: 'other' },
      { id: nativeId() },
      { kind: 'chat' },
      { runtimeDslVersion: '99.0.0' },
    ]) {
      await pool.query('UPDATE runtime_sessions SET data = $2 WHERE id = $1', [
        sessionId,
        { ...original, ...delta },
      ]);
      await expect(read()).rejects.toThrow();
    }
  });

  it('rechecks scope and course existence on every page, including for a non-author', async () => {
    await append(2);
    const resume = { afterSeq: 0, throughSeq: 1 };
    expect(await read({ ...resume, learnerKey: 'bob' })).toBeUndefined();
    expect(await read({ ...resume, stageId: 'other' })).toBeUndefined();
    const foreign = nativeId();
    await store.createSession({ ...session(foreign, NATIVE_CHAT_KIND), learnerKey: 'bob' });
    expect(await read({ learnerKey: 'bob', sessionId: foreign })).toEqual(page(null));
    const absent = nativeId();
    await store.createSession({ ...session(absent, NATIVE_CHAT_KIND), stageId: 'never-saved' });
    expect(await read({ stageId: 'never-saved', sessionId: absent })).toBeUndefined();
    expect(await read({ limit: 1 })).toMatchObject(page(1, 0));
    await deleteCourseAs(owner(), stageId);
    expect(await read(resume)).toBeUndefined();
  });

  it('moves the log through a pending claim without exposing it through generic HTTP', async () => {
    await append(2);
    expect(await read({ limit: 1 })).toMatchObject(page(1, 0));
    const merge = () =>
      call('/runtime/learners/merge', 'POST', {
        fromLearnerKey: learnerKey,
        toLearnerKey: 'local',
      });
    expect((await merge()).status).toBe(403);
    vi.stubEnv('OWNER_SINGLE_USER', 'true');
    expect(await (await merge()).json()).toEqual({ moved: 1 });
    const resume = { afterSeq: 0, throughSeq: 1 };
    expect(await read(resume)).toBeUndefined();
    expect(await read({ ...resume, learnerKey: 'local' })).toMatchObject(page(1, 1));
    expect((await call(pathFor(sessionId))).status).toBe(404);
    expect(await (await call(`${partition('local')}/sessions`)).json()).toEqual([]);
    await store.deleteSession(sessionId);
    expect(await read({ ...resume, learnerKey: 'local' })).toBeUndefined();
  });

  it('lets only one same-tail append win and returns only the new suffix', async () => {
    await append(1);
    const attempts = await Promise.allSettled(
      ['a', 'b'].map((value) =>
        store.appendRecord(record(sessionId, value), { expectedLastSeq: 0 }),
      ),
    );
    const winner = attempts.find((result) => result.status === 'fulfilled');
    const loser = attempts.find((result) => result.status === 'rejected');
    expect(loser?.reason).toBeInstanceOf(RuntimeAppendConflictError);
    expect(await read({ afterSeq: 0 })).toEqual({ records: [winner?.value], throughSeq: 1 });
  });

  it('fetches a short suffix of a long log in one bounded query', async () => {
    await pool.query(
      `INSERT INTO runtime_records (id, session_id, seq, created_at, data)
       SELECT 'message', $1, n, $2, $3::jsonb || jsonb_build_object('seq', n) FROM generate_series(0, 4095) n`,
      [sessionId, iso, record(sessionId)],
    );
    const queries: string[] = [];
    const suffix = await readNativeChatPage(
      {
        async query<Row extends Record<string, unknown>>(sql: string, args?: unknown[]) {
          queries.push(sql);
          const result = await pool.query<Row>(sql, args);
          expect(result.rows).toHaveLength(1);
          expect(result.rows[0].entries).toHaveLength(2);
          return result;
        },
      },
      { ...cursor(), afterSeq: 4093 },
    );
    expect(suffix).toMatchObject(page(4095, 4094, 4095));
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/seq\s*>\s*\$\d/i);
    expect(queries[0]).toMatch(/LIMIT\s+\$\d/i);
    expect(queries[0]).not.toMatch(/\bOFFSET\b/i);
  });
});

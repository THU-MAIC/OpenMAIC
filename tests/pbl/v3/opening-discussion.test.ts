import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { readOpeningDiscussion } from '@/lib/server/pbl-v3/opening-discussion';

vi.mock('server-only', () => ({}));

const db = new PGlite();
const scope = { studyId: 'study', ownerId: 'alice', milestoneId: 'first' };

async function event(session: string, sequence: number, type: string, data: unknown) {
  await db.query('INSERT INTO agent_session_events VALUES ($1,$2,$3,$4)', [
    session,
    sequence,
    type,
    JSON.stringify(data),
  ]);
}

beforeAll(async () => {
  await db.exec(`
    CREATE TABLE pbl_v3_studies (id text PRIMARY KEY,owner_id text,is_reset boolean,state jsonb);
    CREATE TABLE pbl_v3_roles (study_id text,role text,context_key text,session_id text);
    CREATE TABLE agent_sessions (id text PRIMARY KEY,owner_id text,deleted_at timestamptz);
    CREATE TABLE agent_session_events (session_id text,seq int,type text,data jsonb,
      PRIMARY KEY(session_id,seq));
    INSERT INTO pbl_v3_studies VALUES
      ('study','alice',false,'{"journey":"four-stage","position":{"milestoneId":"first"}}'),
      ('repeat','alice',false,'{"journey":"four-stage","position":{"milestoneId":"first"}}'),
      ('other','bob',false,'{"journey":"four-stage","position":{"milestoneId":"first"}}'),
      ('old','alice',false,'{"position":{"milestoneId":"first"}}');
    INSERT INTO agent_sessions VALUES
      ('opening','alice',NULL),('next-opening','alice',NULL),('planner','alice',NULL),
      ('restarted','alice',NULL),('other-opening','bob',NULL),('legacy','alice',NULL);
    INSERT INTO pbl_v3_roles VALUES
      ('study','discussion','first','opening'),('study','discussion','second','next-opening'),
      ('study','planner','first','planner'),('repeat','discussion','first','restarted'),
      ('other','discussion','first','other-opening'),('old','discussion','first','legacy');
  `);
  await event('opening', 1, 'user_message', { pblOpening: true, text: 'host cue' });
  await event('opening', 2, 'message_end', {
    message: {
      role: 'assistant',
      stopReason: 'stop',
      content: [
        { type: 'thinking', thinking: 'private reasoning' },
        { type: 'text', text: 'What matters to you?' },
        { type: 'text', text: 'I might sort by color.' },
      ],
    },
  });
  await event('opening', 3, 'user_message', { text: 'I usually put urgent items first.' });
  await db.query(`INSERT INTO agent_session_events
    SELECT 'opening',seq,'user_message',jsonb_build_object('text','Another item ' || seq)
    FROM generate_series(4,24) seq`);
  await event('opening', 25, 'pbl_turn_retried', {});
  await event('opening', 26, 'session_interrupted', {});
  await event('opening', 27, 'message_update', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'unfinished' }] },
  });
  await event('opening', 28, 'tool_execution_end', { result: 'internal' });
  await event('opening', 29, 'user_message', { pblRepairEvaluationId: 'repair', text: 'host cue' });
  await event('opening', 30, 'user_message', {
    text: '🍎'.repeat(400) + '10%_Reserved' + '🍊'.repeat(400),
  });
  for (const [index, stopReason] of ['aborted', 'length', 'error', 'toolUse'].entries())
    await event('opening', 31 + index, 'message_end', {
      message: {
        role: 'assistant',
        stopReason,
        content: [
          { type: 'text', text: 'Before a tool: ' + stopReason },
          { type: 'toolCall', id: 'board', name: 'wb_open', arguments: {} },
        ],
      },
    });
  for (const [session, text] of [
    ['next-opening', 'I prefer the opposite in milestone two.'],
    ['planner', 'Plan note'],
    ['restarted', 'Another study by Alice'],
    ['other-opening', 'Another learner'],
    ['legacy', 'A seven-step discussion'],
  ])
    await event(session, 1, 'user_message', { text });
}, 30_000);

afterAll(async () => db.close());

it('starts at the earliest original learner turn and pages by durable event sequence', async () => {
  const page = await readOpeningDiscussion(db, scope);
  expect(page.excerpts).toHaveLength(4);
  expect(page.excerpts[0]).toEqual({
    sessionId: 'opening',
    sequence: 3,
    speaker: 'learner',
    text: 'I usually put urgent items first.',
    clipped: false,
  });
  expect(page.nextAfter).toBe(6);
  const next = await readOpeningDiscussion(db, scope, { after: page.nextAfter! });
  expect(next.excerpts.map((entry) => entry.sequence)).toEqual([7, 8, 9, 10]);
  expect(await readOpeningDiscussion(db, scope)).toEqual(page);
  const query = await readOpeningDiscussion(db, scope, { query: 'Urgent' });
  expect(query).toEqual({ milestoneId: 'first', excerpts: [page.excerpts[0]], nextAfter: null });
});

it('locates a literal inside a long message and returns a bounded original excerpt', async () => {
  const { excerpts, nextAfter } = await readOpeningDiscussion(db, scope, { query: '10%_reserved' });
  expect(nextAfter).toBeNull();
  expect(excerpts).toHaveLength(1);
  expect(excerpts[0]).toMatchObject({ sessionId: 'opening', sequence: 30, clipped: true });
  expect(excerpts[0]!.text).toContain('10%_Reserved');
  expect(Array.from(excerpts[0]!.text)).toHaveLength(320);
  expect((await readOpeningDiscussion(db, scope, { query: '10%reserved' })).excerpts).toEqual([]);
  expect((await readOpeningDiscussion(db, scope, { query: '%_' })).excerpts).toHaveLength(1);
});

it('keeps mentor statements, learner statements and host or interrupted records distinct', async () => {
  const lookup = (query: string, speaker: 'mentor' | 'learner') =>
    readOpeningDiscussion(db, scope, { query, speaker });
  expect((await lookup('color', 'mentor')).excerpts).toEqual([
    {
      sessionId: 'opening',
      sequence: 2,
      speaker: 'mentor',
      text: 'I might sort by color.',
      clipped: false,
    },
  ]);
  expect((await lookup('toolUse', 'mentor')).excerpts).toMatchObject([
    { sequence: 34, text: 'Before a tool: toolUse', clipped: false },
  ]);
  for (const [query, speaker] of [
    ['color', 'learner'],
    ['urgent', 'mentor'],
    ['aborted', 'mentor'],
    ['length', 'mentor'],
    ['error', 'mentor'],
    ['reasoning', 'mentor'],
    ['unfinished', 'mentor'],
    ['internal', 'mentor'],
    ['host cue', 'learner'],
  ] as const)
    expect((await lookup(query, speaker)).excerpts).toEqual([]);
});

it('resolves only the live discussion binding of this learner, study and current milestone', async () => {
  for (const query of ['opposite', 'Plan note', 'Another study', 'Another learner', 'seven-step'])
    expect((await readOpeningDiscussion(db, scope, { query })).excerpts).toEqual([]);
  for (const override of [
    { studyId: 'other' },
    { ownerId: 'bob' },
    { milestoneId: 'second' },
    { studyId: 'old' },
  ])
    expect((await readOpeningDiscussion(db, { ...scope, ...override })).excerpts).toEqual([]);
  await db.query(`UPDATE pbl_v3_studies SET state=jsonb_set(state,'{position,milestoneId}','"second"')
    WHERE id='study'`);
  try {
    const second = await readOpeningDiscussion(db, { ...scope, milestoneId: 'second' });
    expect(second.milestoneId).toBe('second');
    expect(second.excerpts.map((entry) => entry.sessionId)).toEqual(['next-opening']);
    expect((await readOpeningDiscussion(db, scope)).excerpts).toEqual([]);
  } finally {
    await db.query(`UPDATE pbl_v3_studies SET state=jsonb_set(state,'{position,milestoneId}','"first"')
      WHERE id='study'`);
  }
});

it('returns no evidence for an empty opening, deleted session, missing binding or reset study', async () => {
  await db.exec('BEGIN');
  try {
    await db.query(`DELETE FROM agent_session_events WHERE session_id='opening' AND type='user_message'
      AND NOT (data ? 'pblOpening' OR data ? 'pblRepairEvaluationId')`);
    expect((await readOpeningDiscussion(db, scope)).excerpts).toEqual([]);
    expect((await readOpeningDiscussion(db, scope, { speaker: 'mentor' })).excerpts).toHaveLength(
      2,
    );
    await event('opening', 40, 'user_message', { text: 'Evidence' });
    for (const mutation of [
      "UPDATE agent_sessions SET deleted_at=now() WHERE id='opening'",
      "UPDATE agent_sessions SET owner_id='bob' WHERE id='opening'",
      "DELETE FROM pbl_v3_roles WHERE session_id='opening'",
      "UPDATE pbl_v3_studies SET is_reset=true WHERE id='study'",
    ]) {
      await db.exec('SAVEPOINT baseline');
      await db.exec(mutation);
      expect(await readOpeningDiscussion(db, scope)).toEqual({
        milestoneId: 'first',
        excerpts: [],
        nextAfter: null,
      });
      await db.exec('ROLLBACK TO baseline');
    }
  } finally {
    await db.exec('ROLLBACK');
  }
});

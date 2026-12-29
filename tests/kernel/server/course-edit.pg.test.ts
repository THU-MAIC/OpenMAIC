/**
 * `POST /v1/courses/{id}/edit` over the Runtime's HTTP entry on PostgreSQL:
 * an edit is applied whole or not at all, to the course as it is stored then. It
 * sets the fields it names and no others, never removes a page it does not name,
 * and can be sent again when its answer was lost.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { claimOwner } from '@/lib/persistence/owner-claims';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import {
  RuntimeApiError,
  type EditCourseBody,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';

import { createGenerationRun } from '../../helpers/create-generation-run';
import { bootKernel, type Kernel } from './_kernel';

const INVALID = { status: 400, code: 'INVALID_REQUEST' };
const NOT_FOUND = { status: 404, code: 'NOT_FOUND' };

let serial = 0;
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

const page = (stageId: string, id: string, order: number, extra: object = {}) => ({
  id,
  stageId,
  type: 'quiz',
  title: `Page ${id}`,
  order,
  content: { type: 'quiz', questions: [] },
  ...extra,
});

describe.skipIf(!process.env.PG_CONTRACT_URL)('editing a course over the Runtime entry', () => {
  let kernel: Kernel;
  let ownerId: string;
  let client: RuntimeClient;
  let id: string;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_course_edit_test');
  });
  afterAll(() => kernel?.close());

  beforeEach(async () => {
    ownerId = `editor-${(serial += 1)}`;
    client = kernel.as(ownerId);
    id = `course-${serial}`;
    const store = await getOwnerScopedDocumentStore(ownerId);
    await store.saveDocument({
      stage: { id, name: 'Plants', createdAt: 1, updatedAt: 1, style: 'plain', whiteboard: [] },
      scenes: [page(id, 'a', 1), page(id, 'b', 2), page(id, 'c', 3)],
      outline: {
        outlines: [],
        producer: 'server-job',
        requirement: 'r',
        createdAt: 1,
        updatedAt: 1,
      },
    } as never);
  });

  const edit = (body: EditCourseBody, as = client) => as.editCourse({ id, body });
  /** A new page, or all of an existing one. */
  const write = (sceneId: string, order: number, extra: object = {}) => ({
    id: sceneId,
    content: page(id, sceneId, order, extra),
  });
  /** Some fields of a page, from a copy of it that may be old. */
  const change = (sceneId: string, fields: object, order = 1) => ({
    ...write(sceneId, order, fields),
    changed: Object.keys(fields),
  });
  /** The pages as `id@order:seq`, in order. */
  const pages = async () =>
    (await client.getCourseSnapshot({ id })).scenes.map(
      ({ id: sceneId, order, seq }) => `${sceneId}@${order}:${seq}`,
    );
  const document = async () =>
    (await (await getOwnerScopedDocumentStore(ownerId)).loadDocument(id))!;
  const titleOf = async (sceneId: string) =>
    (await document()).scenes.find((scene) => scene.id === sceneId)?.title;

  it('writes, moves, adds and removes pages at once, each to the next seq', async () => {
    const before = await client.getCourseSnapshot({ id });
    const { seq } = await edit({
      scenes: [change('a', { title: 'Edited' }), write('new', 2)],
      moved: [
        { id: 'c', order: 3 },
        { id: 'gone', order: 9 },
      ],
      removed: ['b', 'gone-too'],
    });
    expect(await pages()).toEqual(['a@1:2', 'new@2:1', 'c@3:2']);
    const after = await client.getCourseSnapshot({ id });
    expect(after.seq).toBe(seq);
    expect(after.updatedAt).toBeGreaterThan(before.updatedAt);
    expect(after.name).toBe('Plants');
    expect(await titleOf('a')).toBe('Edited');
    expect((await document()).scenes.map(({ order }) => order)).toEqual([1, 2, 3]);
  });

  it('moves the modification time of the course when only a page changes', async () => {
    const before = await client.getCourseSnapshot({ id });
    const { seq } = await edit({ scenes: [change('a', { title: 'Edited' })] });
    const after = await client.getCourseSnapshot({ id });
    expect(after.updatedAt).toBeGreaterThan(before.updatedAt);
    expect(after.seq).toBe(seq);
  });

  it('ignores repeated editor saves without advancing the revision or blocking unsequenced edits', async () => {
    const saveOrder = { writer: 'a'.repeat(21), sequence: 2 };
    const body = { saveOrder, scenes: [change('a', { title: 'Latest' })] };
    const receipt = await edit(body);
    expect(await edit(body)).toEqual(receipt);
    expect(await pages()).toEqual(['a@1:2', 'b@2:1', 'c@3:1']);
    const legacy = await edit({ scenes: [change('a', { title: 'Manual' })] });
    expect(await edit(body)).toEqual(legacy);
    expect(await titleOf('a')).toBe('Manual');
  });

  it('applies nothing of an edit that fails', async () => {
    const before = await client.getCourseSnapshot({ id });
    const failing = write('b', 2, { title: 'Late', content: { type: 'quiz' } });
    await refusal(edit({ removed: ['a'], stage: { style: 'late' }, scenes: [failing] }));
    expect(await client.getCourseSnapshot({ id })).toEqual(before);
    expect((await document()).stage).toMatchObject({ style: 'plain' });
  });

  it('keeps different fields of a page from two writers, and the last of one field', async () => {
    const actions = [{ id: 'x', type: 'speech', text: 'Theirs' }];
    await edit({ scenes: [change('a', { actions })] });
    await edit({ scenes: [change('a', { title: 'First' })] });
    await edit({ scenes: [change('a', { title: 'Second' })] });
    const [a] = (await document()).scenes;
    expect(a).toMatchObject({ title: 'Second', actions });
    expect(await pages()).toEqual(['a@1:4', 'b@2:1', 'c@3:1']);
    // A field the page does not have any more is dropped.
    await edit({ scenes: [{ ...write('a', 1), changed: ['actions'] }] });
    expect((await document()).scenes[0]).toMatchObject({ title: 'Second' });
    expect((await document()).scenes[0]).not.toHaveProperty('actions');
  });

  it('sets the kind of a page together with what it holds', async () => {
    const content = { type: 'interactive', url: '', html: '<p>Hi</p>' };
    await edit({ scenes: [change('a', { type: 'interactive', content })] });
    await edit({ scenes: [{ ...write('a', 1), changed: ['content'] }] });
    expect((await document()).scenes[0]).toMatchObject({ type: 'quiz', content: { type: 'quiz' } });
  });

  it('adds a page again that was removed while someone changed it', async () => {
    await edit({ removed: ['b'] });
    await edit({ scenes: [change('b', { title: 'Still mine' }, 2)] });
    expect(await titleOf('b')).toBe('Still mine');
    expect((await pages()).map((entry) => entry.split(':')[0])).toEqual(['a@1', 'b@2', 'c@3']);
  });

  it('takes edits of different pages made from the same state', async () => {
    await Promise.all([
      edit({ scenes: [change('a', { title: 'One' })] }),
      edit({ scenes: [change('b', { title: 'Two' })] }),
      edit({ scenes: [write('new-1', 4)] }),
      edit({ scenes: [write('new-2', 4)] }),
    ]);
    const now = await pages();
    expect(now.slice(0, 3)).toEqual(['a@1:2', 'b@2:2', 'c@3:1']);
    // Two pages added at one position: both are there, one after the other.
    expect(now.slice(3).map((entry) => entry.split(':')[0]!.split('@')[1])).toEqual(['4', '5']);
  });

  it('can be sent again after a lost answer', async () => {
    const body: EditCourseBody = {
      scenes: [change('a', { title: 'Mine' }), write('new', 4)],
      moved: [{ id: 'c', order: 7 }],
      removed: ['b'],
      stage: { style: 'mine' },
      outline: { requirement: 'mine' },
    };
    await edit(body);
    // Someone else changes something else before it arrives again.
    await edit({ scenes: [change('a', { remark: 'Theirs' })] });
    await edit(body);
    expect((await pages()).map((entry) => entry.split(':')[0])).toEqual(['a@1', 'new@4', 'c@7']);
    const { stage, scenes, outline } = await document();
    expect(scenes[0]).toMatchObject({ title: 'Mine', remark: 'Theirs' });
    expect(stage).toMatchObject({ style: 'mine' });
    expect(outline).toMatchObject({ requirement: 'mine', producer: 'server-job' });
    expect((await kernel.pool.query('SELECT 1 FROM runtime_commands')).rows).toEqual([]);
  });

  it('keeps a page the editor never saw, past the others when its position is taken', async () => {
    await edit({ scenes: [write('agent', 4), write('agent-2', 9)] });
    await edit({ scenes: [write('mine', 4)], removed: ['c'] });
    expect(await pages()).toEqual(['a@1:1', 'b@2:1', 'mine@4:1', 'agent-2@9:1', 'agent@10:2']);
    expect((await document()).scenes.at(-1)).toMatchObject({ id: 'agent', order: 10 });
  });

  it('gives no position twice when a page it changes was moved there meanwhile', async () => {
    await edit({ moved: [{ id: 'a', order: 4 }] });
    await edit({ scenes: [change('a', { title: 'Mine' }), write('new', 4)] });
    expect(await pages()).toEqual(['b@2:1', 'c@3:1', 'new@4:1', 'a@5:3']);
    expect((await document()).scenes.at(-1)).toMatchObject({ title: 'Mine', order: 5 });
  });

  it.each([
    ['adds', () => ({ scenes: [change('b', { title: 'Mine' }, 2), write('new', 2)] }), 'new@2:1'],
    [
      'moves',
      () => ({ scenes: [change('b', { title: 'Mine' }, 2)], moved: [{ id: 'c', order: 2 }] }),
      'c@2:2',
    ],
  ])(
    'gives no position twice when a page it changes was removed meanwhile and it %s another there',
    async (_what, body, atTwo) => {
      await edit({ removed: ['b'] });
      await edit(body());
      const now = await pages();
      expect(now).toContain(atTwo);
      expect(now.at(-1)).toMatch(/^b@/);
      const { scenes } = await document();
      expect(new Set(scenes.map(({ order }) => order)).size).toBe(scenes.length);
      expect(scenes.at(-1)).toMatchObject({ id: 'b', title: 'Mine' });
    },
  );

  it('gives two pages it brings back a position each', async () => {
    await edit({ removed: ['b', 'c'] });
    await edit({ scenes: [change('b', { title: 'B' }, 2), change('c', { title: 'C' }, 2)] });
    expect((await pages()).map((entry) => entry.split(':')[0])).toEqual(['a@1', 'b@2', 'c@3']);
  });

  it('moves a page without touching what another writer put in it', async () => {
    await edit({ scenes: [write('a', 1, { title: 'Theirs' })] });
    await edit({
      moved: [
        { id: 'a', order: 5 },
        { id: 'b', order: 1 },
      ],
    });
    expect(await pages()).toEqual(['b@1:2', 'c@3:1', 'a@5:3']);
    expect(await titleOf('a')).toBe('Theirs');
  });

  it('writes a page that moves to where it is, so its seq can be told', async () => {
    await edit({ moved: [{ id: 'a', order: 1 }] });
    expect(await pages()).toEqual(['a@1:2', 'b@2:1', 'c@3:1']);
  });

  it('sets and drops fields of the course and its outline, and keeps the others', async () => {
    await edit({
      stage: { style: null, languageDirective: 'Use English.' },
      outline: { generationComplete: true },
    });
    const { stage, outline } = await document();
    expect(stage).toMatchObject({ name: 'Plants', languageDirective: 'Use English.' });
    expect(stage).not.toHaveProperty('style');
    expect(outline).toMatchObject({
      generationComplete: true,
      producer: 'server-job',
      requirement: 'r',
      createdAt: 1,
    });
    expect((await client.getCourseSnapshot({ id })).generationComplete).toBe(true);
    const meta = await kernel.pool.query(
      'SELECT generation_complete FROM stage_meta WHERE stage_id = $1',
      [id],
    );
    expect(meta.rows).toEqual([{ generation_complete: true }]);
  });

  it('refuses an edit no course can take', async () => {
    for (const body of [
      { stage: { name: 'New' } },
      { stage: { id: 'other' } },
      { outline: { createdAt: 5 } },
      { scenes: [{ id: 'a', content: page(id, 'b', 1) }] },
      { scenes: [{ id: 'a', content: page('other-course', 'a', 1) }] },
      { scenes: [{ id: 'a', content: { id: 'a' } }] },
      { scenes: [write('a', 1)], removed: ['a'] },
      { scenes: [write('a', 1), write('b', 1)] },
      { scenes: [write('nul-\u0000', 4)] },
    ]) {
      expect(await refusal(edit(body as EditCourseBody))).toEqual(INVALID);
    }
    expect(await pages()).toEqual(['a@1:1', 'b@2:1', 'c@3:1']);
  });

  it('stores a character PostgreSQL has no text for as a replacement', async () => {
    await edit({ scenes: [write('a', 1, { title: 'x\u0000y\ud800' })] });
    expect(await titleOf('a')).toBe('x\ufffdy\ufffd');
  });

  it('restricts the HTML of a slide, as every other write does', async () => {
    const text = (content: string) => ({
      type: 'slide',
      content: {
        type: 'slide',
        canvas: {
          id: 'canvas',
          viewportSize: 1000,
          viewportRatio: 0.5625,
          theme: {
            backgroundColor: '#fff',
            themeColors: ['#000'],
            fontColor: '#000',
            fontName: 'Inter',
          },
          elements: [
            {
              id: 't',
              type: 'text',
              left: 0,
              top: 0,
              width: 10,
              height: 10,
              rotate: 0,
              content,
              defaultFontName: 'Inter',
              defaultColor: '#000',
            },
          ],
        },
      },
    });
    await edit({ scenes: [write('a', 1, text('<p onclick="x()">Hi</p><script>x</script>'))] });
    expect(JSON.stringify((await document()).scenes[0])).toContain('<p>Hi</p>');
    expect(JSON.stringify((await document()).scenes[0])).not.toMatch(/onclick|script/);
  });

  it('takes a page of 20 MB', async () => {
    await edit({ scenes: [write('a', 1, { remark: 'x'.repeat(20_000_000) })] });
    expect(await pages()).toEqual(['a@1:2', 'b@2:1', 'c@3:1']);
  }, 60_000);

  it('brings a course of an older format up to date in the same write', async () => {
    await kernel.pool.query(`UPDATE document_stages SET data = data - 'dslVersion' WHERE id = $1`, [
      id,
    ]);
    await edit({
      scenes: [change('a', { title: 'Edited' })],
      moved: [{ id: 'c', order: 2 }],
      removed: ['b'],
      outline: { generationComplete: true },
    });
    expect(await pages()).toEqual(['a@1:2', 'c@2:2']);
    expect(await titleOf('a')).toBe('Edited');
    expect((await document()).outline).toMatchObject({
      generationComplete: true,
      producer: 'server-job',
    });
    // Current now: the next edit writes its page only.
    await edit({ scenes: [write('a', 1)] });
    expect(await pages()).toEqual(['a@1:3', 'c@2:2']);
  });

  it('raises the revision of each page it names once, in a course of an older format too', async () => {
    const [a] = (await document()).scenes as unknown as Array<Record<string, unknown>>;
    const same = {
      scenes: [{ id: 'a', content: a! }],
      moved: [{ id: 'b', order: 2 }],
    };
    await kernel.pool.query(`UPDATE document_stages SET data = data - 'dslVersion' WHERE id = $1`, [
      id,
    ]);
    await edit(same);
    expect(await pages()).toEqual(['a@1:2', 'b@2:2', 'c@3:1']);
    await edit(same);
    expect(await pages()).toEqual(['a@1:3', 'b@2:3', 'c@3:1']);
  });

  it('is refused for a course the owner may not change', async () => {
    const body = { scenes: [write('a', 1)] };
    expect(await refusal(edit(body, kernel.as('someone-else')))).toEqual(NOT_FOUND);
    await kernel.pool.query(
      `UPDATE document_stages SET data = data || '{"dslVersion":"99.0.0"}' WHERE id = $1`,
      [id],
    );
    expect(await refusal(edit(body))).toEqual({ status: 409, code: 'COURSE_VERSION_UNSUPPORTED' });
    await client.deleteCourse({ id, idempotencyKey: newKey() });
    expect(await refusal(edit(body))).toEqual(NOT_FOUND);
  });

  it('waits for the generation that writes the course', async () => {
    const run = await createGenerationRun(ownerId, { requirement: 'Teach' } as never, {
      maxActiveRunsPerOwner: 5,
      maxWaitingRunsPerOwner: 5,
    });
    await kernel.pool.query(
      `UPDATE generation_runs SET stage_id = $2, state = 'generating' WHERE id = $1`,
      [run.id, id],
    );
    expect(await refusal(edit({ scenes: [write('a', 1)] }))).toEqual({
      status: 409,
      code: 'COURSE_GENERATING',
    });
  });

  it('goes on in the account a visitor signs in to', async () => {
    const visitor = `anon:${crypto.randomUUID()}`;
    const store = await getOwnerScopedDocumentStore(visitor);
    id = `visited-${serial}`;
    await store.saveDocument({
      stage: { id, name: 'Mine', createdAt: 1, updatedAt: 1 },
      scenes: [page(id, 'a', 1)],
    } as never);
    const body = { scenes: [write('a', 1, { title: 'Before signing in' })] };
    await edit(body, kernel.as(visitor));
    await claimOwner(visitor, ownerId, { toKind: 'user' });

    expect((await refusal(edit(body, kernel.as(visitor)))).code).toBe('OWNER_RETIRED');
    await edit({ scenes: [write('a', 1, { title: 'After' })] });
    expect(await titleOf('a')).toBe('After');
  });

  it('keeps what every writer did among edits that interleave at random', async () => {
    let seed = 20261226;
    const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return (seed >> 8) % limit;
    };
    /** The last value each writer gave its own field of a page. */
    const last = new Map<string, string>();
    const writer = async (name: string) => {
      const mine: string[] = ['a', 'b', 'c'];
      for (let step = 0; step < 20; step += 1) {
        const sceneId = mine[random(mine.length)]!;
        const value = `${name}-${step}`;
        const added = `${name}-page-${step}`;
        const action = random(5);
        const body: EditCourseBody =
          action === 0
            ? { scenes: [write(added, random(12) + 1)] }
            : action === 1
              ? { moved: [{ id: sceneId, order: random(12) + 1 }] }
              : { scenes: [change(sceneId, { [name]: value })] };
        if (action === 0) mine.push(added);
        if (action > 1) last.set(`${sceneId}/${name}`, value);
        await edit(body);
        // Some answers are lost, and the edit is sent again.
        if (step % 3 === 0) await edit(body);
      }
      return mine.slice(3);
    };
    const added = (await Promise.all(['w1', 'w2', 'w3', 'w4'].map(writer))).flat();
    const scenes = (await document()).scenes as unknown as Record<string, unknown>[];
    expect(scenes.map((scene) => scene.id).sort()).toEqual(['a', 'b', 'c', ...added].sort());
    expect(new Set(scenes.map(({ order }) => order)).size).toBe(scenes.length);
    for (const [key, value] of last) {
      const [sceneId, field] = key.split('/') as [string, string];
      expect(scenes.find((scene) => scene.id === sceneId)?.[field], key).toBe(value);
    }
  }, 60_000);
});

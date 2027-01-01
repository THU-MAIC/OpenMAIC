/**
 * `POST /v1/courses/{id}/create` over the Runtime's HTTP entry on PostgreSQL: a
 * course is added with its content once, under the id its author chose, and
 * never over a course that is there or was.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { guideCourseIdFor } from '@/lib/persistence/guide-course-id';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import {
  RuntimeApiError,
  type AddCourseBody,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';

import { bootKernel, type Kernel } from './_kernel';

let serial = 0;
const newKey = () => `key-${(serial += 1)}`;

async function refusal(call: Promise<unknown>) {
  const error = await call.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(RuntimeApiError);
  const { status, code } = error as RuntimeApiError;
  return `${status} ${code}`;
}

const page = (stageId: string, id: string, order: number, title = `Page ${id}`) => ({
  id,
  stageId,
  type: 'quiz',
  title,
  order,
  content: { type: 'quiz', questions: [] },
});

const course = (id: string, name = 'Plants'): AddCourseBody => ({
  dslVersion: '0.3.0',
  stage: { id, name, createdAt: 5, updatedAt: 6, style: 'plain' },
  scenes: [page(id, 'a', 1), page(id, 'b', 2)],
  outline: { outlines: [], generationComplete: true, createdAt: 5, updatedAt: 6 },
});

describe.skipIf(!process.env.PG_CONTRACT_URL)('adding a course over the Runtime entry', () => {
  let kernel: Kernel;
  let ownerId: string;
  let client: RuntimeClient;
  let id: string;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_kernel_course_add_test');
  });
  afterAll(() => kernel?.close());

  beforeEach(() => {
    ownerId = `adder-${(serial += 1)}`;
    client = kernel.as(ownerId);
    id = `course-${serial}`;
  });

  const add = (body: AddCourseBody, idempotencyKey = newKey(), as = client, at = id) =>
    as.addCourse({ id: at, idempotencyKey, body });
  const stored = async (as = ownerId) =>
    (await getOwnerScopedDocumentStore(as)).loadDocument(id) as Promise<{
      stage: { name: string; style?: string; createdAt: number };
      scenes: { id: string; title: string }[];
      outline?: { generationComplete?: boolean };
    } | null>;

  it('adds the whole course, which is then edited as any other', async () => {
    const receipt = await add(course(id));
    expect(receipt).toMatchObject({ duplicate: false, resource: { type: 'course', id } });
    expect(await stored()).toMatchObject({
      stage: { name: 'Plants', style: 'plain', createdAt: 5 },
      scenes: [{ id: 'a' }, { id: 'b' }],
      outline: { generationComplete: true },
    });
    const { courses } = await client.listCourses({});
    expect(courses.map((item) => item.id)).toEqual([id]);
    const { seq } = await client.getCourseSnapshot({ id });
    expect(seq).toBe(receipt.seq);
    await client.editCourse({
      id,
      body: {
        scenes: [{ id: 'a', content: page(id, 'a', 1, 'Edited') }],
      },
    });
    expect((await stored())!.scenes[0]!.title).toBe('Edited');
  });

  it('is applied once when its answer was lost, also after the course was edited', async () => {
    const key = newKey();
    const first = await add(course(id), key);
    await client.renameCourse({ id, idempotencyKey: newKey(), body: { name: 'Renamed' } });
    expect(await add(course(id), key)).toEqual({ ...first, duplicate: true });
    expect((await stored())!.stage.name).toBe('Renamed');
    expect(await refusal(add(course(id, 'Other'), key))).toBe('409 IDEMPOTENCY_KEY_REUSED');
  });

  it('never writes over a course that is there, and says whose the id is', async () => {
    await add(course(id));
    expect(await refusal(add(course(id, 'Again')))).toBe('409 COURSE_EXISTS');
    const other = kernel.as(`${ownerId}-other`);
    expect(await refusal(add(course(id, 'Theirs'), newKey(), other))).toBe('409 COURSE_ID_TAKEN');
    expect((await stored())!.stage.name).toBe('Plants');

    await client.deleteCourse({ id, idempotencyKey: newKey() });
    expect(await refusal(add(course(id)))).toBe('409 COURSE_DELETED');
    expect(await refusal(add(course(id), newKey(), other))).toBe('409 COURSE_ID_TAKEN');
    expect(await stored()).toBeNull();
  });

  it('lets one of two concurrent adds through', async () => {
    const answers = await Promise.all(
      ['One', 'Two', 'Three'].map((name) =>
        add(course(id, name)).then(
          () => name,
          (error: RuntimeApiError) => error.code,
        ),
      ),
    );
    const added = answers.filter((answer) => answer !== 'COURSE_EXISTS');
    expect(added).toHaveLength(1);
    expect((await stored())!.stage.name).toBe(added[0]);
  });

  it('gives a library one guide course', async () => {
    const guide = (seed: string) => {
      const guideId = guideCourseIdFor(seed);
      return add(course(guideId), newKey(), client, guideId);
    };
    await guide(ownerId);
    expect(await refusal(guide(`${ownerId}-claimed`))).toBe('403 GUIDE_COURSE_EXISTS');
  });

  it('refuses what is not this course, and stores nothing of it', async () => {
    const good = course(id);
    const bad: AddCourseBody[] = [
      course('another'),
      { ...good, stage: { id } },
      { ...good, scenes: [page('another', 'a', 1)] },
      { ...good, scenes: [page(id, 'a', 1), page(id, 'a', 2)] },
      { ...good, scenes: [{ id: 'a', stageId: id, order: 1 }] },
    ];
    for (const body of bad) expect(await refusal(add(body))).toBe('400 INVALID_REQUEST');
    expect(await refusal(add({ ...good, dslVersion: '99.0.0' }))).toBe(
      '409 COURSE_VERSION_UNSUPPORTED',
    );
    expect(await stored()).toBeNull();
    await add(good);
  });

  it('stores text PostgreSQL cannot hold with a replacement character', async () => {
    await add({ ...course(id), scenes: [page(id, 'a', 1, 'nul \u0000 here')] });
    expect((await stored())!.scenes[0]!.title).toBe('nul \ufffd here');
  });
});

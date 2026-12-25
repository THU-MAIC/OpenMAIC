import { expect, it, vi } from 'vitest';

const listCourses = vi.hoisted(() => vi.fn());
vi.mock('@/lib/course-library-client', () => ({ courseLibrary: { listCourses } }));

import { listStages } from '@/lib/utils/stage-storage';

it('says which listed courses another owner has', async () => {
  const course = { name: 'Course', sceneCount: 1, createdAt: 1 };
  listCourses.mockResolvedValue([
    { ...course, id: 'mine', updatedAt: 2, owned: true },
    { ...course, id: 'shared', updatedAt: 1, owned: false },
  ]);
  const [mine, shared] = await listStages();
  expect(mine).toMatchObject({ id: 'mine' });
  expect(mine).not.toHaveProperty('isOwner');
  expect(shared).toMatchObject({ id: 'shared', isOwner: false });
});

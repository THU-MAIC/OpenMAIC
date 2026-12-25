import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { claimOwner } from '@/lib/persistence/owner-claims';
import * as merges from '@/lib/persistence/owner-merges';
import * as courses from '@/lib/server/courses/access';
import { PRINCIPAL_HEADER } from '@/runtime/contract/generated/sdk';
import { SERVICE_KEY, servicePrincipal } from './_kernel';
import { useChatList } from './classroom-list-fixture';

const teacher = 'user:teacher';
const authorize = courses.authorizeCourseRead;
const path = (courseId: string) => `/v1/classroom-chats?${new URLSearchParams({ courseId })}`;

/** The body of a refusal, checked not to carry any of `secrets`. */
async function refusal(response: Response, ...secrets: string[]) {
  const text = await response.text();
  for (const secret of secrets) expect(text).not.toContain(secret);
  return JSON.parse(text) as { error: { code: string } };
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('Classroom chat list across identity changes', () => {
  const app = useChatList('kernel_classroom_list_identity');

  // The principal the web app forwards for an anonymous cookie.
  const asLegacyAnonymous = (ownerId: string, courseId: string) =>
    fetch(app.kernel.connection.url + path(courseId), {
      headers: {
        authorization: `Bearer ${SERVICE_KEY}`,
        [PRINCIPAL_HEADER]: Buffer.from(
          JSON.stringify({
            ...servicePrincipal(ownerId),
            kind: 'anonymous',
            assurance: 'unverified-legacy',
          }),
        ).toString('base64url'),
      },
    });

  it('refuses a page read before a claim committed during the second access check', async () => {
    const anon = `anon:${randomUUID()}`;
    const account = `user:${randomUUID()}`;
    const courseId = await app.newCourse(teacher);
    const mine = await app.seed(courseId, account, 'Account question');
    const theirs = await app.seed(courseId, anon, 'Anonymous question');
    const secrets = [anon, mine, theirs, 'Account question', 'Anonymous question'];
    let claim: Awaited<ReturnType<typeof claimOwner>> | undefined;
    const access = vi.spyOn(courses, 'authorizeCourseRead');
    access.mockImplementationOnce(authorize).mockImplementationOnce(async (...args) => {
      claim = await claimOwner(anon, account, { fromAssurance: 'unverified-legacy' });
      return authorize(...args);
    });
    try {
      const refused = await asLegacyAnonymous(anon, courseId);
      expect(refused.status).toBe(403);
      expect((await refusal(refused, ...secrets)).error.code).toBe('OWNER_RETIRED');
      expect(claim).toMatchObject({ status: 'claimed' });
      expect(access.mock.calls.map(([, p, id]) => [p.ownerId, p.kind, p.assurance, id])).toEqual([
        [anon, 'anonymous', 'unverified-legacy', courseId],
        [anon, 'anonymous', 'unverified-legacy', courseId],
      ]);
    } finally {
      access.mockRestore();
    }
    const { chats } = await app.list(account, courseId);
    expect(chats.map((chat) => chat.id).sort()).toEqual([mine, theirs].sort());
    const again = await asLegacyAnonymous(anon, courseId);
    expect(again.status).toBe(403);
    expect((await refusal(again, ...secrets)).error.code).toBe('OWNER_RETIRED');
  });

  it.each([
    ['fails', () => Promise.reject(new Error('PRIVATE retirement detail'))],
    ['hangs', () => new Promise<boolean>(() => {})],
  ] as const)(
    'answers 503 without chats when the retirement check %s, then lists on retry',
    async (_outcome, check) => {
      const anon = `anon:${randomUUID()}`;
      const courseId = await app.newCourse(teacher);
      const chatId = await app.seed(courseId, anon, 'Pending question');
      const strict = vi.spyOn(merges, 'isOwnerRetired').mockImplementationOnce(check);
      try {
        const response = await app.kernel.fetch(anon, path(courseId));
        expect(response.status).toBe(503);
        expect(response.headers.get('retry-after')).toBe('2');
        await refusal(response, anon, chatId, 'Pending question', 'PRIVATE');
        const { chats } = await app.list(anon, courseId);
        expect(chats.map((chat) => chat.id)).toEqual([chatId]);
        expect(strict).toHaveBeenCalledWith(expect.anything(), anon);
      } finally {
        strict.mockRestore();
      }
    },
    15_000,
  );

  it('answers 404 without chats when the course is deleted before the page is delivered', async () => {
    const owner = `user:${randomUUID()}`;
    const courseId = await app.newCourse(teacher);
    const chatId = await app.seed(courseId, owner, 'Deleted course question');
    const access = vi.spyOn(courses, 'authorizeCourseRead');
    access.mockImplementationOnce(authorize).mockImplementationOnce(async (...args) => {
      await app.kernel.pool.query('UPDATE stage_meta SET deleted_at=now() WHERE stage_id=$1', [
        courseId,
      ]);
      return authorize(...args);
    });
    try {
      const response = await app.kernel.fetch(owner, path(courseId));
      expect(response.status).toBe(404);
      const body = await refusal(response, owner, chatId, 'Deleted course question');
      expect(body.error.code).toBe('NOT_FOUND');
      expect(access).toHaveBeenCalledTimes(2);
    } finally {
      access.mockRestore();
    }
  });
});

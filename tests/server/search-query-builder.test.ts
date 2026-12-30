import { afterEach, expect, it, vi } from 'vitest';
import { buildSearchQuery } from '@/lib/server/search-query-builder';
import { ServiceCallRefusedError } from '@/lib/server/service-calls/refusal';
import { buildPrompt } from '@/lib/prompts';

vi.mock('@/lib/prompts', async (original) => {
  const prompts = await original<typeof import('@/lib/prompts')>();
  return { ...prompts, buildPrompt: vi.fn(prompts.buildPrompt) };
});
afterEach(() => vi.clearAllMocks());

it.each([
  ['a'.repeat(50), undefined],
  ['b'.repeat(400), undefined],
  [' '.repeat(70) + 'c'.repeat(380), undefined],
  ['a\n b', ' \t '],
])('skips short normalized input %#', async (raw, pdf) => {
  const ai = vi.fn();
  const query = raw.trim().replace(/\s+/g, ' ');
  expect(await buildSearchQuery(raw, pdf, ai)).toEqual({
    query,
    rawRequirementLength: query.length,
    finalQueryLength: query.length,
    hasPdfContext: false,
    rewriteAttempted: false,
  });
  expect(ai).not.toHaveBeenCalled();
  expect(buildPrompt).not.toHaveBeenCalled();
});
it('keeps trigger metadata for an empty question', async () => {
  expect(await buildSearchQuery(' \n', 'paper', vi.fn())).toEqual({
    query: '',
    hasPdfContext: true,
    rewriteAttempted: true,
    rawRequirementLength: 0,
    finalQueryLength: 0,
  });
  expect(buildPrompt).not.toHaveBeenCalled();
});
it('renders both templates and normalizes the answer after 400 characters', async () => {
  const ai = vi.fn(async (system: string, user: string) => {
    expect(system).toContain('320');
    expect(system).not.toContain('{{snippet');
    expect(user).toContain('None');
    return JSON.stringify({ query: ' concise\n topic ' });
  });
  expect(await buildSearchQuery('a'.repeat(401), undefined, ai)).toEqual({
    query: 'concise topic',
    rawRequirementLength: 401,
    finalQueryLength: 13,
    hasPdfContext: false,
    rewriteAttempted: true,
  });
});
it('bounds the normalized excerpt and the returned query independently', async () => {
  const ai = vi.fn(async () => JSON.stringify({ query: ' A\n\t' + 'z'.repeat(500) }));
  expect(await buildSearchQuery('this  article', 'a\n  b' + 'p'.repeat(12000), ai)).toMatchObject({
    hasPdfContext: true,
    rewriteAttempted: true,
    query: 'A ' + 'z'.repeat(348),
    finalQueryLength: 350,
  });
  expect(buildPrompt).toHaveBeenCalledWith('web-search-query-rewrite', {
    requirement: 'this article',
    pdfExcerpt: 'a b' + 'p'.repeat(6997),
  });
});
it('falls back without truncating the original question', async () => {
  const raw = 'q'.repeat(450);
  const fallback = { query: raw, finalQueryLength: 450, rewriteAttempted: true };
  for (const ai of [
    undefined,
    async () => '{}',
    async () => 'not json',
    async () => '{"query":"   "}',
    async () => {
      throw new Error('timeout');
    },
  ]) {
    expect(await buildSearchQuery(raw, undefined, ai)).toMatchObject(fallback);
  }
  vi.mocked(buildPrompt).mockReturnValueOnce(null);
  const ai = vi.fn();
  expect(await buildSearchQuery(raw, undefined, ai)).toMatchObject(fallback);
  expect(ai).not.toHaveBeenCalled();
});
it('preserves the exact outer failure for a host denial', async () => {
  const denied = new ServiceCallRefusedError(402, 'QUOTA', 'Limit', new Headers());
  for (const reason of [
    denied,
    new Error('wrapped', { cause: denied }),
    Object.assign(new Error('retry'), { lastError: denied }),
  ]) {
    await expect(
      buildSearchQuery('topic', 'source', async () => {
        throw reason;
      }),
    ).rejects.toBe(reason);
  }
});

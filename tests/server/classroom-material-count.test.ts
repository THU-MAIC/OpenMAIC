import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('the configured classroom attachment count', () => {
  it.each([undefined, '', '   '])('defaults to five for %s', async (value) => {
    vi.stubEnv('OPENMAIC_MAX_CLASSROOM_MATERIALS', value);
    vi.resetModules();
    const { MAX_CLASSROOM_MATERIALS } = await import('@/lib/server/classroom-materials');
    expect(MAX_CLASSROOM_MATERIALS).toBe(5);
  });

  it.each(['0', '-1', '1.5', 'NaN', 'Infinity', '0x10', '1e2', '9007199254740992'])(
    'rejects invalid configuration %s',
    async (value) => {
      vi.stubEnv('OPENMAIC_MAX_CLASSROOM_MATERIALS', value);
      vi.resetModules();
      await expect(import('@/lib/server/classroom-materials')).rejects.toThrow(
        'OPENMAIC_MAX_CLASSROOM_MATERIALS must be a positive integer',
      );
    },
  );

  it.each([1, 12])('advertises and enforces the same limit of %i', async (limit) => {
    vi.stubEnv('OPENMAIC_MAX_CLASSROOM_MATERIALS', String(limit));
    vi.resetModules();
    const { parseRunInput } = await import('@/lib/server/generation/run/input');
    const { GET } = await import('@/app/api/generate-classroom/capabilities/route');
    const response = await GET(
      new NextRequest('http://localhost/api/generate-classroom/capabilities'),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.materials).toMatchObject({
      maxCount: limit,
      maxTotalBytes: 150 * 1024 * 1024,
    });
    const ids = Array.from({ length: limit + 1 }, (_, i) => `mat_${String(i).padStart(26, '0')}`);
    expect(
      parseRunInput({ requirement: 'Teach fractions', materialIds: ids.slice(0, limit) }).ok,
    ).toBe(true);
    expect(parseRunInput({ requirement: 'Teach fractions', materialIds: ids })).toEqual({
      ok: false,
      message: `materialIds must be an array of at most ${limit} material ids`,
    });
  });
});

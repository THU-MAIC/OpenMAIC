import { afterEach, describe, expect, it, vi } from 'vitest';

import { runWithRequestHeaders } from '@/lib/server/http';
import { anonymousCookieMethod } from '@/lib/server/identity/anonymous-cookie';
import { OWNER_ROLES, type OwnerAuthMethodResult } from '@/lib/server/identity/types';
import { resetOwnerAuthenticationForTests } from '@/lib/server/identity/registry';
import { requireContextOwner, resolveRequestOwner } from '@/lib/server/identity/resolve';
import { withRequestOwner } from '@/lib/server/identity/with-owner';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EXISTING = 'a652e716-0e2e-47f5-8432-4ee60f6f0977';
const MAX_AGE_400_DAYS = 400 * 24 * 60 * 60;
const COOKIE_SHAPE =
  /^anonymous_id=[0-9a-f-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=34560000$/i;
const RENEWAL = `anonymous_id=${'a652e716-0e2e-47f5-8432-4ee60f6f0977'}; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000`;

const anonymousCookie = anonymousCookieMethod;

function success(outcome: OwnerAuthMethodResult) {
  if (outcome.status !== 'authenticated') throw new Error('expected a principal');
  return outcome;
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetOwnerAuthenticationForTests();
});

describe('anonymousCookie: route requests', () => {
  it('mints a UUID-backed anonymous owner when the cookie is absent', async () => {
    const outcome = success(await anonymousCookie.authenticate(new Request('http://localhost/a')));
    const { principal } = outcome;

    expect(principal.ownerId.startsWith('anon:')).toBe(true);
    expect(principal.ownerId.slice('anon:'.length)).toMatch(UUID_V4);
    expect(principal.kind).toBe('anonymous');
    expect(principal.assurance).toBe('minted');
    expect(outcome.setCookies).toEqual([
      expect.stringContaining(`anonymous_id=${principal.ownerId.slice('anon:'.length)}`),
    ]);
  });

  it('reuses a valid anonymous cookie and renews that same value for 400 days', async () => {
    const outcome = success(
      await anonymousCookie.authenticate(
        new Request('http://localhost/a', {
          headers: { cookie: `theme=dark; anonymous_id=${EXISTING}; locale=en` },
        }),
      ),
    );

    expect(outcome.principal.ownerId).toBe(`anon:${EXISTING}`);
    expect(outcome.principal.assurance).toBe('unverified-legacy');
    expect(outcome.setCookies).toEqual([RENEWAL]);
    expect(MAX_AGE_400_DAYS).toBe(34_560_000);
  });

  it.each([
    ['not a UUID', 'anonymous_id=not-a-uuid'],
    ['a UUID of another version', 'anonymous_id=a652e716-0e2e-17f5-8432-4ee60f6f0977'],
    ['an undecodable value', 'anonymous_id=%E0%A4%A'],
  ])('re-mints, never refuses, a malformed cookie (%s)', async (_label, cookie) => {
    const outcome = await anonymousCookie.authenticate(
      new Request('http://localhost/a', { headers: { cookie } }),
    );

    expect(outcome.status).toBe('authenticated');
    const { principal, setCookies } = success(outcome);
    expect(principal.assurance).toBe('minted');
    expect(setCookies).toHaveLength(1);
  });

  it('sets a long-lived, HTTP-only, SameSite=Lax cookie at the root path', async () => {
    const { setCookies } = success(
      await anonymousCookie.authenticate(new Request('http://localhost/a')),
    );
    expect(setCookies?.[0]).toMatch(COOKIE_SHAPE);
  });

  it('adds Secure to the cookie in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { setCookies } = success(
      await anonymousCookie.authenticate(new Request('https://example.test/a')),
    );
    expect(setCookies?.[0]).toMatch(/; Secure$/);
  });

  it('omits Secure when COOKIE_SECURE=0', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('COOKIE_SECURE', '0');
    const { setCookies } = success(
      await anonymousCookie.authenticate(new Request('http://localhost/a')),
    );
    expect(setCookies?.[0]).toMatch(COOKIE_SHAPE);
  });

  it('grants no core role: an anonymous owner may not publish', async () => {
    const { principal } = success(await anonymousCookie.authenticate(new Request('http://x/a')));
    expect(principal.roles.has(OWNER_ROLES.coursePublish)).toBe(false);
    expect(principal.roles.has(OWNER_ROLES.admin)).toBe(false);
  });
});

describe('anonymousCookie: the default seam', () => {
  it('is what resolves a request when nothing is configured', async () => {
    const outcome = await resolveRequestOwner(
      new Request('http://localhost/a', { headers: { cookie: `anonymous_id=${EXISTING}` } }),
    );
    expect(outcome).toMatchObject({ ok: true, principal: { ownerId: `anon:${EXISTING}` } });
  });

  it('carries a minted cookie on a success response', async () => {
    const response = await withRequestOwner(new Request('http://localhost/a'), async (_p, h) =>
      Response.json({ ok: true }, { headers: h }),
    );
    expect(response.headers.get('set-cookie')).toMatch(COOKIE_SHAPE);
  });

  it('carries a minted cookie on an error response the handler builds', async () => {
    const response = await withRequestOwner(new Request('http://localhost/a'), async (_p, h) =>
      Response.json({ error: 'nope' }, { status: 404, headers: h }),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('set-cookie')).toMatch(COOKIE_SHAPE);
  });

  it('carries a minted cookie on the 500 of a handler that throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await withRequestOwner(new Request('http://localhost/a'), async () => {
      throw new Error('boom');
    });
    expect(response.status).toBe(500);
    expect(response.headers.get('set-cookie')).toMatch(COOKIE_SHAPE);
    vi.mocked(console.error).mockRestore();
  });
});

describe('anonymousCookie: renewal on route responses', () => {
  const presenting = (cookie: string) => new Request('http://localhost/a', { headers: { cookie } });

  it('renews the presented value on a success, an error and a 500', async () => {
    for (const status of [200, 404]) {
      const response = await withRequestOwner(
        presenting(`anonymous_id=${EXISTING}`),
        async (_p, h) => Response.json({}, { status, headers: h }),
      );
      expect(response.headers.getSetCookie()).toEqual([RENEWAL]);
    }
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failed = await withRequestOwner(presenting(`anonymous_id=${EXISTING}`), async () => {
      throw new Error('boom');
    });
    expect(failed.headers.getSetCookie()).toEqual([RENEWAL]);
  });

  it('never renews a value other than the one presented', async () => {
    const response = await withRequestOwner(
      presenting(`anonymous_id=not-a-uuid; theme=${EXISTING}`),
      async (_p, h) => Response.json({}, { headers: h }),
    );
    const [value] = response.headers.getSetCookie();
    expect(value).toMatch(COOKIE_SHAPE);
    expect(value).not.toContain(EXISTING);
  });

  it.each([
    ['before', true],
    ['after', false],
  ])(
    'drops the renewal from a response that clears the cookie (clear merged %s it)',
    async (_order, clearFirst) => {
      const clear = 'anonymous_id=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
      const response = await withRequestOwner(
        presenting(`anonymous_id=${EXISTING}`),
        async (_p, h) => {
          const built = Response.json({}, { status: 403 });
          if (clearFirst) built.headers.append('set-cookie', clear);
          for (const [name, value] of h.entries()) built.headers.append(name, value);
          if (!clearFirst) built.headers.append('set-cookie', clear);
          return built;
        },
      );
      expect(response.headers.getSetCookie()).toEqual([clear]);
    },
  );

  it('does not renew for a principal a host method authenticated', async () => {
    const { configureOwnerAuthentication } = await import('@/lib/server/identity');
    configureOwnerAuthentication({
      methods: [
        {
          name: 'host',
          authenticate: async () => ({
            status: 'authenticated',
            principal: {
              ownerId: 'user:alice',
              kind: 'user',
              roles: new Set(),
              assurance: 'verified',
            },
          }),
        },
      ],
    });
    const response = await withRequestOwner(presenting(`anonymous_id=${EXISTING}`), async (_p, h) =>
      Response.json({}, { headers: h }),
    );
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});

describe('anonymousCookie: Server Actions', () => {
  const ownerWith = (cookie?: string) =>
    runWithRequestHeaders(new Headers(cookie ? { cookie } : {}), requireContextOwner);

  it('reuses the cookie of the current request', async () => {
    await expect(ownerWith(`anonymous_id=${EXISTING}`)).resolves.toMatchObject({
      ownerId: `anon:${EXISTING}`,
      kind: 'anonymous',
    });
  });

  it.each([undefined, 'anonymous_id=forged'])(
    'mints no owner that would be lost with its cookie (%s)',
    async (cookie) => {
      await expect(ownerWith(cookie)).rejects.toThrow(/anonymous owner cookie/);
    },
  );

  it('resolves the shared owner instead when one is configured', async () => {
    vi.stubEnv('ACCESS_CODE', 'demo-code-that-is-long-enough');
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', 'team-alpha');
    await expect(ownerWith(`anonymous_id=${EXISTING}`)).resolves.toMatchObject({
      ownerId: 'team-alpha',
      kind: 'shared',
    });
  });
});

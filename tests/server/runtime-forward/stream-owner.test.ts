/** What becomes of an open stream of `/api/v1/*` when its browser is signed out. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const upstream = vi.hoisted(() => ({
  response: undefined as Response | undefined,
  ended: vi.fn(),
}));
vi.mock('@/lib/server/runtime-forward/forward', async (original) => ({
  ...(await original<typeof import('@/lib/server/runtime-forward/forward')>()),
  callRuntime: async () => upstream.response!,
}));

import { GET } from '@/app/api/v1/[...path]/route';
import { configureOwnerAuthentication, type OwnerAuthMethodResult } from '@/lib/server/identity';
import { resetOwnerAuthenticationForTests } from '@/lib/server/identity/registry';
import { STREAM_OWNER_CHECK_MS } from '@/lib/server/runtime-forward/stream-owner';

const RUN = 'run-AAAAAAAAAAAAAAAA';
const text = (value: string) => new TextEncoder().encode(value);

let source: ReadableStreamDefaultController<Uint8Array>;
let session: () => OwnerAuthMethodResult;
const authenticate = vi.fn(async () => session());

const signedIn = (ownerId: string): OwnerAuthMethodResult => ({
  status: 'authenticated',
  principal: { ownerId, kind: 'user', roles: new Set(), assurance: 'verified' },
});

beforeEach(() => {
  vi.stubEnv('DATABASE_URL', undefined);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  authenticate.mockClear();
  upstream.ended.mockClear();
  upstream.response = new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) => void (source = controller),
      cancel: () => upstream.ended(),
    }),
    { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
  );
  session = () => signedIn('user:ada');
  resetOwnerAuthenticationForTests();
  configureOwnerAuthentication({
    methods: [{ name: 'session', authenticate }],
    anonymousFallback: true,
  });
});
afterEach(() => {
  resetOwnerAuthenticationForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function open(path = `/generations/${RUN}/events`) {
  const response = await GET(new Request(`http://web.example/api/v1${path}`));
  const reader = response.body!.getReader();
  source.enqueue(text('first'));
  expect((await reader.read()).value).toEqual(text('first'));
  return { response, reader };
}

const nextCheck = () => vi.advanceTimersByTimeAsync(STREAM_OWNER_CHECK_MS);

describe('an open stream', () => {
  it('goes on while the browser is signed in as the same owner', async () => {
    const { reader } = await open();
    await nextCheck();
    await nextCheck();
    // Once to open it, and once per check: not the memoized first answer.
    expect(authenticate).toHaveBeenCalledTimes(3);
    source.enqueue(text('second'));
    expect((await reader.read()).value).toEqual(text('second'));
  });

  it.each([
    ['the credential is refused', () => ({ status: 'invalid' }) as const],
    ['nobody is signed in', () => ({ status: 'not-applicable' }) as const],
    ['somebody else is signed in', () => signedIn('user:bo')],
  ])('ends at the next check once %s', async (_label, now) => {
    const { reader } = await open();
    const rest = reader.read();
    session = now;
    await nextCheck();
    expect((await rest).done).toBe(true);
    expect(upstream.ended).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['/notifications', '/sessions/session-1/events'])(
    'is checked at %s too',
    async (path) => {
      const { reader } = await open(path);
      session = () => ({ status: 'invalid' });
      await nextCheck();
      expect((await reader.read()).done).toBe(true);
    },
  );

  it('stays open when the check fails, and is checked again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { reader } = await open();
    session = () => {
      throw new Error('The database is down');
    };
    await nextCheck();
    source.enqueue(text('second'));
    expect((await reader.read()).value).toEqual(text('second'));
    session = () => ({ status: 'invalid' });
    await nextCheck();
    expect((await reader.read()).done).toBe(true);
  });

  it('of an anonymous owner is not checked', async () => {
    session = () => ({ status: 'not-applicable' });
    const { reader } = await open();
    expect(vi.getTimerCount()).toBe(0);
    source.enqueue(text('second'));
    expect((await reader.read()).value).toEqual(text('second'));
    expect(authenticate).toHaveBeenCalledTimes(1);
  });

  it('leaves no timer when the browser goes', async () => {
    await (await open()).reader.cancel();
    expect(upstream.ended).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timer when the Runtime ends it', async () => {
    const { reader } = await open();
    source.close();
    expect((await reader.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timer when the connection to the Runtime breaks', async () => {
    const { reader } = await open();
    source.error(new Error('reset'));
    await expect(reader.read()).rejects.toThrow('reset');
    expect(vi.getTimerCount()).toBe(0);
  });
});

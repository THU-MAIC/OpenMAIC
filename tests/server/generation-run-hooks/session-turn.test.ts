/** What core makes of a host's answer to `authorizeSessionTurn`. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  configureGenerationRunHooks,
  type SessionTurnContext,
} from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import {
  HostRefusedError,
  MAX_REFUSAL_MESSAGE_LENGTH,
} from '@/lib/server/generation-run-hooks/admission';
import { admitSessionTurn } from '@/lib/server/generation-run-hooks/session-turn';

const CONTEXT: SessionTurnContext = {
  action: 'create',
  principal: {
    ownerId: 'user:1',
    kind: 'user',
    roles: new Set(),
    assurance: 'verified',
  },
  ownerId: 'user:1',
  running: false,
  headers: new Headers(),
};
const REFUSAL = { allow: false, status: 429, code: 'NO_CREDIT', message: 'No credit left' };

afterEach(() => {
  vi.useRealTimers();
  resetGenerationRunHooksForTests();
});

function decide(answer: () => unknown, context = CONTEXT) {
  resetGenerationRunHooksForTests();
  configureGenerationRunHooks({
    name: 'host',
    authorizeSessionTurn: async () => answer() as never,
  });
  return admitSessionTurn(context);
}
async function refused(answer: () => unknown): Promise<HostRefusedError> {
  const error = await decide(answer).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(HostRefusedError);
  return error as HostRefusedError;
}

describe('authorizeSessionTurn', () => {
  it('admits with the attributes, or with none', async () => {
    expect(await decide(() => ({ allow: true, attributes: { plan: 'full' } }))).toEqual({
      plan: 'full',
    });
    expect(await decide(() => ({ allow: true }))).toEqual({});
  });

  it('answers a refusal with the status, the code and the headers of the host', async () => {
    const error = await refused(() => ({ ...REFUSAL, headers: { 'Retry-After': '60' } }));
    expect(error).toMatchObject({ status: 429, code: 'NO_CREDIT', message: 'No credit left' });
    expect(error.headers.get('retry-after')).toBe('60');
  });

  it('keeps a message to one line without control characters, and cuts a long one', async () => {
    const message = (text: string) =>
      refused(() => ({ ...REFUSAL, message: text })).then((error) => error.message);
    expect(await message('No\r\ncredit \u001b[31mleft\u2028<b>now</b>')).toBe(
      'No credit  [31mleft <b>now</b>',
    );
    const cut = [...(await message('🌊'.repeat(400)))];
    expect(cut).toHaveLength(MAX_REFUSAL_MESSAGE_LENGTH);
    expect(cut.slice(-2)).toEqual(['🌊', '…']);
  });

  it.each([
    ['nothing', () => undefined],
    ['no decision', () => ({})],
    ['a refusal without a message', () => ({ ...REFUSAL, message: undefined })],
    ['a code of the wrong form', () => ({ ...REFUSAL, code: 'no credit' })],
    ['a status of success', () => ({ ...REFUSAL, status: 200 })],
    ['401', () => ({ ...REFUSAL, status: 401 })],
    ['a server error', () => ({ ...REFUSAL, status: 503 })],
    ['attributes that are not strings', () => ({ allow: true, attributes: { n: 1 } })],
    ['attributes that are too large', () => ({ allow: true, attributes: { n: 'x'.repeat(9000) } })],
    [
      'a throw',
      () => {
        throw new Error('postgres://host:secret@db');
      },
    ],
  ])('takes %s for a fault and tells the client nothing of it', async (_, answer) => {
    const error = await refused(answer);
    expect(error).toMatchObject({ status: 500, code: 'TURN_CHECK_FAILED' });
    expect(error.message).toContain('Nothing was sent');
    expect(error.message).not.toContain('secret');
  });

  it('waits five seconds and no longer', async () => {
    vi.useFakeTimers();
    let settled = false;
    const answer = refused(() => new Promise(() => {})).finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await answer).code).toBe('TURN_CHECK_FAILED');
  });

  it('gives the host the headers without any credential', async () => {
    let seen: Headers | undefined;
    configureGenerationRunHooks({
      name: 'host',
      authorizeSessionTurn: async ({ headers }) => {
        seen = headers;
        return { allow: true };
      },
    });
    const headers = new Headers({
      authorization: 'Bearer x',
      'proxy-authorization': 'Basic x',
      cookie: 'session=x',
      'x-openmaic-principal': 'x',
      'x-openmaic-key-scope': 'resource',
      'x-client-channel': 'desktop',
    });
    await admitSessionTurn({ ...CONTEXT, headers });
    expect([...seen!]).toEqual([['x-client-channel', 'desktop']]);
    expect(headers.get('cookie')).toBe('session=x');
  });
});

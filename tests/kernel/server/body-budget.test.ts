/** What bounds the recordings the Runtime holds in memory at once. */
import { request as httpRequest, type ClientRequest } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AUDIO_BODY_BYTES } from '@/runtime/contract';
import { BodyBudget } from '@/runtime/server/body-budget';
import { json, type OperationHandler } from '@/runtime/server/handler';
import { listen, type RuntimeListener } from '@/runtime/server/http';
import { serviceKeyIdentity } from '@/runtime/server/service-key';

/** Whether `promise` has settled, after all that could settle it now. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise((resolve) => setImmediate(resolve));
  return done;
}

describe('BodyBudget', () => {
  const never = new AbortController().signal;

  it('starts what fits, in order, as what others held is given back', async () => {
    const budget = new BodyBudget(100);
    const release = await budget.hold(60, never);
    const large = budget.hold(60, never);
    // It would fit, but the larger one came before.
    const small = budget.hold(10, never);
    expect(await settled(large)).toBe(false);
    expect(await settled(small)).toBe(false);
    release();
    await Promise.all([large, small]);
  });

  it('lets one go that stops waiting, and holds nothing for it', async () => {
    const budget = new BodyBudget(100);
    const leaving = new AbortController();
    const release = await budget.hold(60, never);
    const left = budget.hold(100, leaving.signal);
    const small = budget.hold(40, never);
    leaving.abort(new Error('gone'));
    await expect(left).rejects.toThrow('gone');
    release();
    (await small)();
    await budget.hold(100, never);
    await expect(budget.hold(1, leaving.signal)).rejects.toThrow('gone');
  });

  it('keeps what is held for a caller that went away until its work is done', async () => {
    const budget = new BodyBudget(100);
    const caller = new AbortController();
    const release = await budget.hold(100, caller.signal);
    const next = budget.hold(1, never);
    caller.abort();
    expect(await settled(next)).toBe(false);
    release();
    await next;
  });
});

describe('the requests that carry a recording', () => {
  let listener: RuntimeListener | undefined;
  const open: ClientRequest[] = [];
  afterEach(async () => {
    for (const request of open.splice(0)) request.destroy();
    await listener?.close();
  });

  it('wait unread while four of the largest are held, and go on when one ends', async () => {
    const transcribe = vi.fn<OperationHandler<'transcribe'>>(async () =>
      json(200, { text: 'heard' }),
    );
    listener = await listen(
      {
        authenticator: {
          localToken: 'token',
          localOwner: () => ({
            ownerId: 'local',
            kind: 'user',
            roles: new Set(),
            assurance: 'verified',
          }),
          identity: serviceKeyIdentity('s'.repeat(40)),
        },
        handlers: { transcribe },
      },
      '127.0.0.1',
      0,
    );
    const url = `http://127.0.0.1:${listener.address.port}/v1/transcriptions`;
    const headers = { authorization: 'Bearer token', 'content-type': 'application/json' };
    const send = () =>
      fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ audio: 'AAAA', mimeType: 'audio/webm' }),
      });

    // Announced, and never sent whole.
    for (let index = 0; index < 4; index += 1) {
      const request = httpRequest(url, {
        method: 'POST',
        headers: { ...headers, 'content-length': AUDIO_BODY_BYTES },
      });
      request.on('error', () => {});
      request.flushHeaders();
      open.push(request);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));

    const waiting = send();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(transcribe).not.toHaveBeenCalled();
    open.pop()!.destroy();
    const answer = await waiting;
    expect(await answer.json()).toEqual({ text: 'heard' });
    expect(transcribe).toHaveBeenCalledOnce();
  });
});

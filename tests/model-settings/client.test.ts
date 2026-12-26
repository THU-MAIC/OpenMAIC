import { describe, expect, it, vi } from 'vitest';

import {
  createModelSettingsClient,
  findSlot,
  isLlmConfigured,
  needsFirstRunSetup,
  type ModelSettingsView,
} from '@/lib/model-settings/client';

import { fillRecommended } from '@/lib/model-settings/edit';

import {
  MODEL_SETTINGS_UPDATE_URL,
  MODEL_SETTINGS_URL,
  modelSettingsAnswer,
  modelSettingsReceipt,
} from '../helpers/model-settings-view';

import { chatPreset, makeView, withLlm, withSlots, workspaceProvider } from './fixtures';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** The settings, and the receipt of a change, as the web server passes them on. */
const answer = (view: ModelSettingsView) => json(modelSettingsAnswer(view));
const saved = (seq: number) => json(modelSettingsReceipt(seq), 202);
const isWrite = (init?: RequestInit) => init?.method === 'POST';

describe('model settings client', () => {
  it('loads the view and notifies subscribers', async () => {
    const view = makeView({ revision: 3 });
    const fetchImpl = vi.fn(async () => answer(view));
    const client = createModelSettingsClient(fetchImpl);
    const listener = vi.fn();
    client.subscribe(listener);

    const state = await client.load();

    expect(state).toEqual({ phase: 'ready', view });
    expect(client.getState().view).toEqual(state.view);
    expect(listener).toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledWith(
      MODEL_SETTINGS_URL,
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('shares one request between concurrent loads', async () => {
    const fetchImpl = vi.fn(async () => answer(makeView()));
    const client = createModelSettingsClient(fetchImpl);
    await Promise.all([client.load(), client.load()]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('enriches the current saved choices without delaying settings or reviving a replaced view', async () => {
    const endpoint = '/api/chatgpt-plan/models';
    const personal = {
      ...workspaceProvider('personal'),
      accountModelsUrl: endpoint,
      capabilities: { chat: { models: [{ id: 'one', name: 'one' }] } },
    };
    const view = makeView({ revision: 1, providers: [personal] });
    const pending: ((response: Response) => void)[] = [];
    const fetchImpl = async (url: string) => {
      if (url === MODEL_SETTINGS_UPDATE_URL) return saved(1);
      return url === endpoint
        ? new Promise<Response>((resolve) => pending.push(resolve))
        : answer(view);
    };
    const client = createModelSettingsClient(fetchImpl);
    await client.load();
    expect(client.getState()).toEqual({ phase: 'ready', view });
    expect(pending).toHaveLength(1);
    const catalogue = (name: string) =>
      json({
        success: true,
        models: [
          { id: 'outside', name: 'Outside the saved list' },
          {
            id: 'one',
            name,
            contextWindow: 150000,
            vision: true,
            thinking: {
              control: 'effort',
              requestAdapter: 'openai',
              effortValues: ['low', 'high'],
            },
          },
        ],
      });
    pending[0](catalogue('Personal model'));
    const rows = () => client.getState().view?.providers[0]?.capabilities.chat?.models;
    await vi.waitFor(() =>
      expect(rows()).toEqual([
        {
          id: 'one',
          name: 'Personal model',
          contextWindow: 150000,
          capabilities: {
            vision: true,
            thinking: {
              control: 'effort',
              requestAdapter: 'openai',
              effortValues: ['low', 'high'],
            },
          },
        },
      ]),
    );
    await client.apply({ kind: 'slots', set: { llm: 'personal:one' } });
    expect(pending).toHaveLength(2);
    pending[1](catalogue('Renamed model'));
    await vi.waitFor(() => expect(rows()?.[0].name).toBe('Renamed model'));
    await client.load({ fresh: true });
    client.adopt(null);
    pending[2](catalogue('Former account'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.getState().view).toBeNull();
  });

  it('reports a server without persistence as unavailable', async () => {
    const client = createModelSettingsClient(
      async () => new Response('Not found', { status: 404 }),
    );
    expect((await client.load()).phase).toBe('unavailable');
    const result = await client.apply({ kind: 'slots', clear: ['llm'] });
    expect(result).toMatchObject({ ok: false, reason: 'unavailable' });
  });

  it('keeps the last view when a reload fails', async () => {
    const view = makeView({ revision: 1 });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(view))
      .mockRejectedValueOnce(new Error('offline'));
    const client = createModelSettingsClient(fetchImpl);
    await client.load();
    const state = await client.load();
    expect(state).toMatchObject({ phase: 'error', view, error: 'offline' });
  });

  it('writes against the revision it read and takes the view after it', async () => {
    const before = makeView({ revision: 4 });
    const after = makeView({ revision: 5 });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(before))
      .mockResolvedValueOnce(saved(5))
      .mockResolvedValueOnce(answer(after));
    const client = createModelSettingsClient(fetchImpl);
    await client.load();

    const change = { kind: 'slots', set: { llm: 'acme:acme-large' } } as const;
    const result = await client.apply(change);

    expect(result).toEqual({ ok: true, view: after });
    expect(client.getState().view?.revision).toBe(5);
    const [url, init] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect([url, init.method]).toEqual([MODEL_SETTINGS_UPDATE_URL, 'POST']);
    expect(new Headers(init.headers).get('idempotency-key')).toBeTruthy();
    expect(JSON.parse(init.body as string)).toEqual({ expectedSeq: 4, change });
  });

  it('loads first when nothing was read yet', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(makeView({ revision: null })))
      .mockResolvedValueOnce(saved(1))
      .mockResolvedValueOnce(answer(makeView({ revision: 1 })));
    const client = createModelSettingsClient(fetchImpl);
    const result = await client.apply({ kind: 'remove-provider', id: 'acme' });
    expect(result.ok).toBe(true);
    const [, init] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(init.body as string).expectedSeq).toBe(0);
  });

  it('returns an unconfirmed outcome, reloaded, when the answer to a write is lost', async () => {
    const before = makeView({ revision: 1 });
    const after = makeView({ revision: 2 });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(before))
      .mockResolvedValueOnce(new Response('{"seq":2,"res', { status: 202 }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(answer(after));
    const client = createModelSettingsClient(fetchImpl);
    await client.load();

    const result = await client.apply({ kind: 'slots', clear: ['tts'] });

    expect(result).toMatchObject({ ok: false, reason: 'unconfirmed', view: after });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(client.getState()).toMatchObject({ phase: 'ready', view: after });
  });

  it('reconciles a write whose request fails in transport: it may have been saved', async () => {
    const after = makeView({ revision: 2 });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(makeView({ revision: 1 })))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(answer(after));
    const client = createModelSettingsClient(fetchImpl);
    await client.load();

    const result = await client.apply({ kind: 'remove-provider', id: 'acme' });

    expect(result).toEqual({
      ok: false,
      reason: 'unconfirmed',
      message: 'Failed to fetch',
      view: after,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('sends a write whose answer was lost once more, with the same key', async () => {
    const after = makeView({ revision: 2 });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(makeView({ revision: 1 })))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(saved(2))
      .mockResolvedValueOnce(answer(after));
    const client = createModelSettingsClient(fetchImpl);
    await client.load();

    const result = await client.apply({ kind: 'remove-provider', id: 'acme' });

    expect(result).toEqual({ ok: true, view: after });
    const [first, second] = fetchImpl.mock.calls.slice(1, 3) as [string, RequestInit][];
    expect(second).toEqual(first);
  });

  it('does not report a saved change with settings from before it', async () => {
    const before = makeView({ revision: 1 });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(before))
      .mockResolvedValueOnce(saved(2))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const client = createModelSettingsClient(fetchImpl);
    await client.load();
    expect(await client.apply({ kind: 'slots', clear: ['tts'] })).toEqual({
      ok: false,
      reason: 'unconfirmed',
      message: 'Failed to fetch',
    });
  });

  it('stays unconfirmed, without a view, when the reload fails too', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(makeView({ revision: 1 })))
      .mockRejectedValue(new TypeError('Failed to fetch'));
    const client = createModelSettingsClient(fetchImpl);
    await client.load();

    const result = await client.apply({ kind: 'slots', clear: ['tts'] });

    expect(result).toEqual({ ok: false, reason: 'unconfirmed', message: 'Failed to fetch' });
    expect(client.getState().phase).toBe('error');
  });

  it.each([
    [500, json({ error: { code: 'INTERNAL_ERROR', message: 'Could not save' } }, 500), 1],
    // The web server never got the answer: sent once more.
    [504, new Response('<html>Gateway Timeout</html>', { status: 504 }), 2],
  ])('treats a %i answer to a write as unconfirmed', async (_, refusal, attempts) => {
    const committed = makeView({ revision: 2 });
    const fetchImpl = vi.fn().mockResolvedValueOnce(answer(makeView({ revision: 1 })));
    for (let i = 0; i < attempts; i++) fetchImpl.mockResolvedValueOnce(refusal.clone());
    fetchImpl.mockResolvedValueOnce(answer(committed));
    const client = createModelSettingsClient(fetchImpl);
    await client.load();

    const result = await client.apply({ kind: 'provider', id: 'acme', preset: 'acme' });

    expect(result).toMatchObject({ ok: false, reason: 'unconfirmed', view: committed });
    expect(fetchImpl).toHaveBeenCalledTimes(attempts + 2);
  });

  it('does not reload after a refusal (4xx): nothing was saved', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(makeView({ revision: 1 })))
      .mockResolvedValueOnce(json({ error: { code: 'X', message: 'no' } }, 422));
    const client = createModelSettingsClient(fetchImpl);
    await client.load();
    expect(await client.apply({ kind: 'slots', clear: ['tts'] })).toMatchObject({
      ok: false,
      reason: 'failed',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('reloads on a stale revision and says so', async () => {
    const stale = makeView({ revision: 1 });
    const fresh = makeView({ revision: 2 });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(stale))
      .mockResolvedValueOnce(
        json({ error: { code: 'CONFLICT', message: 'The settings changed; reload them' } }, 409),
      )
      .mockResolvedValueOnce(answer(fresh));
    const client = createModelSettingsClient(fetchImpl);
    await client.load();

    const result = await client.apply({ kind: 'slots', clear: ['tts'] });

    expect(result).toMatchObject({ ok: false, reason: 'conflict', code: 'CONFLICT' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(client.getState()).toMatchObject({ phase: 'ready', view: fresh });
  });

  it('reloads when the deployment has locked a slot meanwhile', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(makeView({ revision: 1 })))
      .mockResolvedValueOnce(
        json({ error: { code: 'SLOT_LOCKED', message: 'llm is set by the deployment' } }, 409),
      )
      .mockResolvedValueOnce(answer(makeView({ revision: 1 })));
    const client = createModelSettingsClient(fetchImpl);
    await client.load();
    const result = await client.apply({ kind: 'slots', set: { llm: 'a:b' } });
    expect(result).toMatchObject({
      ok: false,
      reason: 'locked',
      message: 'llm is set by the deployment',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('passes a refused change through with the server message and keeps the view', async () => {
    const view = makeView({ revision: 1 });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(view))
      .mockResolvedValueOnce(
        json({ error: { code: 'INVALID_PROVIDER', message: 'The preset needs a base URL' } }, 400),
      );
    const client = createModelSettingsClient(fetchImpl);
    await client.load();
    const result = await client.apply({ kind: 'provider', id: 'x', preset: 'openai-compatible' });
    expect(result).toEqual({
      ok: false,
      reason: 'invalid',
      code: 'INVALID_PROVIDER',
      message: 'The preset needs a base URL',
    });
    expect(client.getState().view).toEqual(view);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('language model helpers', () => {
  const assigned: ModelSettingsView['slots'][number]['effective'] = {
    status: 'assigned',
    resolvedAt: 'llm',
    source: 'workspace',
    requirements: [],
    providerId: 'acme',
    providerSource: 'workspace',
    presetId: 'acme',
    registryId: 'openai',
    modelId: 'acme-large',
  };

  it('knows whether a language model is configured', () => {
    expect(isLlmConfigured(null)).toBe(false);
    expect(isLlmConfigured(makeView())).toBe(false);
    expect(isLlmConfigured(withSlots(makeView(), { llm: { effective: assigned } }))).toBe(true);
  });

  it('offers the first-run setup only while llm is empty and not locked', () => {
    expect(needsFirstRunSetup(makeView())).toBe(true);
    expect(needsFirstRunSetup(withSlots(makeView(), { llm: { locked: true } }))).toBe(false);
    expect(needsFirstRunSetup(withSlots(makeView(), { llm: { effective: assigned } }))).toBe(false);
  });
});

describe('read ordering', () => {
  /** A fetch whose answers are released by hand, in any order. */
  function manualFetch() {
    const pending: { init?: RequestInit; resolve: (response: Response) => void }[] = [];
    const fetchImpl = vi.fn(
      (_input: string, init?: RequestInit) =>
        new Promise<Response>((resolve) => pending.push({ init, resolve })),
    );
    return { fetchImpl, pending };
  }
  const tick = () => new Promise((settle) => setTimeout(settle, 0));

  it('never lets a read that started before a write answer replace it', async () => {
    const { fetchImpl, pending } = manualFetch();
    const client = createModelSettingsClient(fetchImpl);
    const first = client.load();
    pending[0].resolve(answer(makeView({ revision: 4 })));
    await first;

    const write = client.apply({ kind: 'slots', clear: ['tts'] });
    await tick();
    const read = client.load({ fresh: true });
    await tick();
    pending[1].resolve(saved(5));
    await tick();
    pending[3].resolve(answer(makeView({ revision: 5 })));
    await write;
    // The read began before the one after the write: dropped, even though its
    // revision is not older.
    pending[2].resolve(answer(makeView({ revision: 5, presets: [] })));
    await read;

    expect(client.getState()).toMatchObject({ phase: 'ready', view: { revision: 5 } });
    expect(client.getState().view?.presets.length).toBeGreaterThan(0);
  });

  it('drops an older read that answers after a newer one', async () => {
    const { fetchImpl, pending } = manualFetch();
    const client = createModelSettingsClient(fetchImpl);
    const older = client.load();
    const newer = client.load({ fresh: true });
    pending[1].resolve(answer(makeView({ revision: 7 })));
    await newer;
    pending[0].resolve(answer(makeView({ revision: 6 })));
    await older;
    expect(client.getState()).toMatchObject({ phase: 'ready', view: { revision: 7 } });
  });

  it('drops an answer older than the view it holds', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(answer(makeView({ revision: 5 })))
      .mockResolvedValueOnce(answer(makeView({ revision: 3 })));
    const client = createModelSettingsClient(fetchImpl);
    await client.load();
    await client.load();
    expect(client.getState()).toMatchObject({ phase: 'ready', view: { revision: 5 } });
  });

  it('keeps a newer read when an older write answer arrives after it', async () => {
    const { fetchImpl, pending } = manualFetch();
    const client = createModelSettingsClient(fetchImpl);
    const first = client.load();
    pending[0].resolve(answer(makeView({ revision: 4 })));
    await first;

    const write = client.apply({ kind: 'slots', clear: ['tts'] });
    await tick();
    const read = client.load({ fresh: true });
    await tick();
    // The read answers first with a later revision (another change landed too) …
    pending[2].resolve(answer(makeView({ revision: 6 })));
    await read;
    // … then the write's own answer, at revision 5, arrives late.
    pending[1].resolve(saved(5));
    await tick();
    pending[3].resolve(answer(makeView({ revision: 6 })));
    const result = await write;

    expect(client.getState().view?.revision).toBe(6);
    expect(result).toMatchObject({ ok: true, view: { revision: 6 } });
  });

  it('takes a later revision from a read that began before an older write answer landed', async () => {
    const { fetchImpl, pending } = manualFetch();
    const client = createModelSettingsClient(fetchImpl);
    const first = client.load();
    pending[0].resolve(answer(makeView({ revision: 4 })));
    await first;

    const write = client.apply({ kind: 'slots', clear: ['tts'] });
    await tick();
    const read = client.load({ fresh: true });
    await tick();
    pending[1].resolve(saved(5));
    await tick();
    pending[3].resolve(answer(makeView({ revision: 5 })));
    await write;
    // The read began before revision 5 was adopted, but it carries revision 6.
    pending[2].resolve(answer(makeView({ revision: 6 })));
    await read;

    expect(client.getState()).toMatchObject({ phase: 'ready', view: { revision: 6 } });
  });

  it('does not let a read begun before the view was forgotten bring it back', async () => {
    const { fetchImpl, pending } = manualFetch();
    const client = createModelSettingsClient(fetchImpl);
    const first = client.load();
    pending[0].resolve(answer(makeView({ revision: 4 })));
    await first;

    const read = client.load({ fresh: true });
    client.adopt(null);
    pending[1].resolve(answer(makeView({ revision: 4 })));
    await read;

    expect(client.getState().view).toBeNull();
    // A read begun after it is taken.
    const next = client.load();
    pending[2].resolve(answer(makeView({ revision: 7 })));
    await next;
    expect(client.getState().view?.revision).toBe(7);
  });

  it('discards a higher revision read from the previous workspace after the next workspace loads', async () => {
    const { fetchImpl, pending } = manualFetch();
    const client = createModelSettingsClient(fetchImpl);
    const previous = client.load();
    client.adopt(null);
    const next = client.load({ fresh: true });
    const current = makeView({ revision: 1 });
    pending[1].resolve(answer(current));
    await next;
    pending[0].resolve(answer(makeView({ revision: 25 })));
    expect((await previous).view).toBeNull();
    expect(client.getState()).toEqual({ phase: 'ready', view: current });
  });

  it('cancels a write queued behind a previous workspace read and starts the next read independently', async () => {
    const { fetchImpl, pending } = manualFetch();
    const client = createModelSettingsClient(fetchImpl);
    const oldView = makeView({ revision: 20 });
    client.adopt(oldView);
    const previous = client.load();
    const write = client.apply({ kind: 'slots', clear: ['tts'] }, oldView);
    client.adopt(null);
    const next = client.load();
    expect(pending).toHaveLength(2);
    const current = makeView({ revision: 1 });
    pending[1].resolve(answer(current));
    await next;
    pending[0].resolve(answer(oldView));
    await previous;
    expect(pending.some((call) => isWrite(call.init))).toBe(false);
    expect(await write).toMatchObject({ ok: false });
    expect(client.getState().view).toEqual(current);
  });

  it.each([200, 404, 409, 500])(
    'discards a late write response (%i) from the previous workspace without reloading the next one',
    async (status) => {
      const { fetchImpl, pending } = manualFetch();
      const client = createModelSettingsClient(fetchImpl);
      client.adopt(makeView({ revision: 20 }));
      const write = client.apply({ kind: 'slots', clear: ['tts'] });
      client.adopt(null);
      const next = client.load();
      const current = makeView({ revision: 1 });
      pending[1].resolve(answer(current));
      await next;
      pending[0].resolve(status === 200 ? saved(21) : json({}, status));
      await tick();
      expect(pending).toHaveLength(2);
      expect(await write).toMatchObject({ ok: false, reason: 'failed' });
      expect(client.getState()).toEqual({ phase: 'ready', view: current });
    },
  );

  it('cancels a previous workspace write while it waits for a conflict reload', async () => {
    const { fetchImpl, pending } = manualFetch();
    const client = createModelSettingsClient(fetchImpl);
    client.adopt(makeView({ revision: 20 }));
    const write = client.apply({ kind: 'slots', clear: ['tts'] });
    pending[0].resolve(json({ error: { code: 'CONFLICT' } }, 409));
    await tick();
    expect(pending).toHaveLength(2);
    client.adopt(null);
    const next = client.load({ fresh: true });
    const current = makeView({ revision: 1 });
    pending[2].resolve(answer(current));
    await next;
    pending[1].resolve(answer(makeView({ revision: 25 })));
    const result = await write;
    expect(result).toMatchObject({ ok: false, reason: 'failed' });
    expect(result).not.toHaveProperty('view');
    expect(client.getState().view).toEqual(current);
  });
});

describe('changes are bound to the view they were worked out from', () => {
  it('does not let a retry overwrite a slot a pending reload shows was set meanwhile', async () => {
    // A tiny server: a revision and the stored slots; a stale revision is refused.
    const server = {
      view: makeView({ revision: 1, providers: [workspaceProvider('acme')] }),
    };
    const writes: number[] = [];
    let releaseReload: (() => void) | undefined;
    let gets = 0;
    const fetchImpl = vi.fn(async (_input: string, init?: RequestInit) => {
      if (isWrite(init)) {
        const { expectedSeq } = JSON.parse(init!.body as string) as { expectedSeq: number };
        writes.push(expectedSeq);
        if (expectedSeq !== server.view.revision) {
          return json({ error: { code: 'CONFLICT', message: 'The settings changed' } }, 409);
        }
        server.view = {
          ...withLlm(server.view, 'acme:acme-large'),
          revision: expectedSeq + 1,
        };
        return saved(expectedSeq + 1);
      }
      gets++;
      // The second read is held back until the test releases it.
      if (gets === 2) await new Promise<void>((resolve) => (releaseReload = resolve));
      return answer(server.view);
    });
    const client = createModelSettingsClient(fetchImpl);
    const seen = (await client.load()).view!;

    // Another session sets the default model; a reload is on its way.
    server.view = { ...withLlm(server.view, 'acme:acme-small'), revision: 2 };
    const reload = client.load({ fresh: true });
    // A retry works out its assignments from the view it saw (llm empty) …
    const fill = fillRecommended(client.apply, seen, chatPreset, 'acme');
    await new Promise((settle) => setTimeout(settle, 0));
    releaseReload!();
    await reload;
    const result = await fill;

    // … and is sent against that view's revision, so the server refuses it.
    expect(writes).toEqual([1]);
    expect(result).toMatchObject({ status: 'partial', reason: 'conflict' });
    expect(findSlot(server.view, 'llm')?.assignment).toBe('acme:acme-small');
    expect(client.getState().view?.revision).toBe(2);
  });
});

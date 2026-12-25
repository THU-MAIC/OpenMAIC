// @vitest-environment jsdom
import { act, createElement, Fragment, StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LearningView } from '@/lib/pbl/v3/types';
import type { LearningWorkbench } from '@/lib/pbl/v3/workbench';
import type { ApplicationObservation } from '@/lib/pbl/v3/application';
import { SandboxRequestError } from '@/components/sandbox/client';
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const mocks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('@/lib/pbl/study-client', async () => ({
  studyClient: (await import('./application-study-client')).applicationStudyClient(mocks.request),
}));
import {
  ApplicationPreview,
  ApplicationPreviewToggle,
} from '@/components/scene-renderers/pbl/v3/application-preview';
import { useApplicationPreview } from '@/components/scene-renderers/pbl/v3/use-application-preview';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  mocks.request.mockReset();
});
const view = {
  id: 'study',
  environmentId: 'environment',
  busy: false,
  revision: 0,
  environment: { ready: true },
  application: { title: 'Preview', description: 'Course-specific help.' },
} as LearningView;
const sourceWrite = [
  {
    id: 'source-write-turn',
    speaker: 'coder',
    status: 'running',
    parts: [
      { id: 'write', kind: 'tool', action: 'write', status: 'running', args: { path: 'app.py' } },
    ],
  },
] as LearningView['conversation'];
const workbench = { environmentId: 'environment', epoch: 0 } as LearningWorkbench;

describe('embedded preview renewal', () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  const exchange = vi.fn<(url: URL) => Promise<Response>>();
  beforeEach(async () => {
    vi.useFakeTimers();
    mockPreviewGrants(300_000);
    exchange
      .mockReset()
      .mockImplementation(async () => Response.json({ expiresAt: Date.now() + 300_000 }));
    vi.stubGlobal('fetch', exchange);
    f = await fixture();
  });
  afterEach(() => f.cleanup());
  const fixedPage: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  const previewOrigin = 'https://isolated.example';
  const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

  async function signalPreview(frame: HTMLIFrameElement, data: Record<string, unknown>) {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          origin: previewOrigin,
          data,
        }),
      );
    });
  }

  function mockPreviewGrants(lifetime: number) {
    mocks.request.mockImplementation(async (_url, input) => ({
      ...running,
      preview: {
        url: previewOrigin + '/__openmaic_preview#' + input.id,
        expiresAt: Date.now() + lifetime,
      },
    }));
  }

  async function openFixedPage(page = f) {
    await act(async () =>
      page.root.render(createElement(Harness, { current: fixedPage, automatic: true })),
    );
    const frame = page.host.querySelector('iframe')!;
    await signalPreview(frame, { type: 'openmaic-preview-ready' });
    return frame;
  }

  const activity = (expiresAt: number) => ({ type: 'openmaic-preview-activity', expiresAt });

  it.each(['fixed HTML', 'process'] as const)(
    'renews before a shorter activity deadline without replaying application input (%s)',
    async (kind) => {
      mockPreviewGrants(900_000);
      const current = kind === 'fixed HTML' ? fixedPage : view;
      await act(async () =>
        f.root.render(createElement(Harness, { current, runtime: displayedRuntime })),
      );
      await f.click();
      const frame = f.host.querySelector('iframe')!;
      await signalPreview(frame, { type: 'openmaic-preview-ready' });
      const page = frame.contentDocument!;
      page.write('<!doctype html><input><button>Run</button>');
      page.close();
      const input = page.querySelector('input')!;
      const execute = vi.fn();
      page.querySelector('button')!.onclick = execute;
      input.value = 'unfinished';
      input.focus();
      const src = frame.src;
      await signalPreview(frame, activity(Date.now() + 100_000));
      expect(new URL(src).searchParams.get('openmaic-renew')).toBe(
        kind === 'fixed HTML' ? 'owner' : null,
      );
      await signalPreview(frame, activity(Date.now() + 500_000));
      await advance(39_999);
      expect(exchange).not.toHaveBeenCalled();
      await advance(1);
      expect(exchange).toHaveBeenCalledOnce();
      expect(exchange.mock.calls[0][0].pathname).toBe('/__openmaic_renew');
      await advance(60_001);
      expect(f.host.querySelector('iframe')).toBe(frame);
      expect(frame.src).toBe(src);
      expect(frame.hidden || frame.hasAttribute('inert')).toBe(false);
      expect(frame.contentDocument!.activeElement).toBe(input);
      expect(input.value).toBe('unfinished');
      expect(execute).not.toHaveBeenCalled();
      frame.contentDocument!.querySelector('button')!.click();
      expect(execute).toHaveBeenCalledOnce();
      expect(mocks.request.mock.calls.map(([, body]) => body.action)).toEqual(
        kind === 'fixed HTML' ? ['open', 'frontend', 'frontend'] : ['open', 'renew'],
      );
    },
  );

  it.each(['fixed HTML', 'process'] as const)(
    'loads the page again from its new address after the Runtime restarted on another port (%s)',
    async (kind) => {
      const current = kind === 'fixed HTML' ? fixedPage : view;
      let port = 4100;
      mocks.request.mockImplementation(async (_url, input) => ({
        ...running,
        preview: {
          url: `http://id.localhost:${port}/__openmaic_preview#${input.id}`,
          expiresAt: Date.now() + 300_000,
        },
      }));
      const ready = (frame: HTMLIFrameElement) =>
        act(async () => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: frame.contentWindow,
              origin: new URL(frame.src).origin,
              data: { type: 'openmaic-preview-ready' },
            }),
          );
        });
      await act(async () =>
        f.root.render(createElement(Harness, { current, runtime: displayedRuntime })),
      );
      await f.click();
      const before = f.host.querySelector('iframe')!;
      expect(new URL(before.src).port).toBe('4100');
      await ready(before);

      // While it is down, the renewals fail and the page stays.
      port = 4200;
      mocks.request.mockRejectedValueOnce(new TypeError('Offline'));
      await advance(240_000);
      expect(f.host.querySelector('iframe')).toBe(before);
      await advance(15_000);
      const frames = [...f.host.querySelectorAll('iframe')];
      const after = frames.at(-1)!;
      expect(new URL(after.src).origin).toBe('http://id.localhost:4200');
      // Its shell exchanges the ticket: the old cookie belongs to the old address.
      expect(new URL(after.src).hash).not.toBe('');
      expect(exchange).not.toHaveBeenCalled();
      await ready(after);
      expect([...f.host.querySelectorAll('iframe')]).toEqual([after]);
      expect(after.hidden || after.hasAttribute('inert')).toBe(false);

      // From here on the page is renewed in place as before.
      await advance(240_000);
      expect(exchange).toHaveBeenCalledOnce();
      expect(exchange.mock.calls[0][0].origin).toBe('http://id.localhost:4200');
      expect(f.host.querySelector('iframe')).toBe(after);
      expect(mocks.request.mock.calls.filter(([, body]) => body.action === 'open')).toHaveLength(1);
    },
  );

  describe.each(['fixed HTML', 'process'] as const)(
    'when the connection of the page is restored (%s)',
    (kind) => {
      const current = kind === 'fixed HTML' ? fixedPage : view;
      const asked = () =>
        mocks.request.mock.calls.filter(([action]) => action !== 'open' && action !== 'status');
      let port: number;
      let initial: number;
      const show = (props: Partial<Parameters<typeof Harness>[0]> = {}) =>
        act(async () =>
          f.root.render(createElement(Harness, { current, runtime: displayedRuntime, ...props })),
        );
      const ready = (frame: HTMLIFrameElement) =>
        act(async () => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: frame.contentWindow,
              origin: new URL(frame.src).origin,
              data: { type: 'openmaic-preview-ready' },
            }),
          );
        });
      const answer = (id: string) => ({
        ...running,
        preview: {
          url: `http://id.localhost:${port}/__openmaic_preview#${id}`,
          expiresAt: Date.now() + 900_000,
        },
      });
      let frame: HTMLIFrameElement;
      beforeEach(async () => {
        port = 4100;
        mocks.request.mockImplementation(async (_action, input) => answer(input.id));
        await show();
        await f.click();
        frame = f.host.querySelector('iframe')!;
        await ready(frame);
        initial = asked().length;
      });
      const frames = () => [...f.host.querySelectorAll('iframe')];

      it('loads the page at once from its new address', async () => {
        await show({ connected: false });
        port = 4200;
        expect(asked()).toHaveLength(initial);
        await show({ connected: true });
        expect(asked()).toHaveLength(initial + 1);
        const after = frames().at(-1)!;
        expect(new URL(after.src).origin).toBe('http://id.localhost:4200');
        await ready(after);
        expect(frames()).toEqual([after]);
        expect(after.hidden || after.hasAttribute('inert')).toBe(false);
        await advance(60_000);
        expect(asked()).toHaveLength(initial + 1);
      });

      it('leaves the page alone at the same address', async () => {
        const { src } = frame;
        await show({ connected: false });
        await show({ connected: true });
        expect(asked()).toHaveLength(initial + 1);
        await advance(60_000);
        expect(asked()).toHaveLength(initial + 1);
        expect(frames()).toEqual([frame]);
        expect(frame.src).toBe(src);
        expect(frame.hidden || frame.hasAttribute('inert')).toBe(false);
        expect(exchange).not.toHaveBeenCalled();
        // Its renewal comes when it was due.
        await advance(780_000);
        expect(exchange).toHaveBeenCalledOnce();
      });

      it('asks once at a time, and once more for what was restored meanwhile', async () => {
        const answers: (() => void)[] = [];
        mocks.request.mockImplementation(
          (_action, input) =>
            new Promise((resolve) => answers.push(() => resolve(answer(input.id)))),
        );
        for (let i = 0; i < 4; i++) {
          await show({ connected: false });
          await show({ connected: true });
        }
        expect(asked()).toHaveLength(initial + 1);
        await act(async () => answers[0]());
        expect(asked()).toHaveLength(initial + 2);
        port = 4200;
        await act(async () => answers[1]());
        expect(new URL(frames().at(-1)!.src).port).toBe('4200');
        await advance(1_000);
        expect(asked()).toHaveLength(initial + 2);
      });

      it('leaves a failed check to the next renewal', async () => {
        mocks.request.mockRejectedValueOnce(new SandboxRequestError('Busy', 503));
        await show({ connected: false });
        await show({ connected: true });
        await advance(60_000);
        expect(asked()).toHaveLength(initial + 1);
        expect(frames()).toEqual([frame]);
        expect(frame.hidden).toBe(false);
      });

      it('makes up for a renewal that came due during the check', async () => {
        await advance(835_000);
        const { promise, resolve } = Promise.withResolvers<object>();
        mocks.request.mockReturnValueOnce(promise);
        await show({ connected: false });
        await show({ connected: true });
        await advance(10_000);
        expect(exchange).not.toHaveBeenCalled();
        await act(async () => resolve(answer('check')));
        await advance(0);
        expect(exchange).toHaveBeenCalledOnce();
        expect(frames()).toEqual([frame]);
      });

      it('asks also when the state of the program is confirmed only later', async () => {
        await show({ connected: false });
        port = 4200;
        const unknown = { ...displayedRuntime, runState: 'unknown' as const };
        await show({ connected: true, runtime: unknown });
        await show({ connected: true });
        await advance(0);
        expect(new URL(frames().at(-1)!.src).port).toBe('4200');
        // One that the change of state interrupted was cancelled before the next.
        const interrupted = asked().slice(initial, -1) as [string, object, AbortSignal][];
        expect(interrupted.every(([, , signal]) => signal.aborted)).toBe(true);
      });
    },
  );

  it('keeps fixed-page access through a temporary outage even after four failed attempts', async () => {
    const frame = await openFixedPage();
    for (let i = 0; i < 4; i++) exchange.mockResolvedValueOnce(new Response(null, { status: 503 }));
    // Continuous input must neither replace nor postpone the owner exchange.
    await signalPreview(frame, activity(Date.now() + 800_000));
    await advance(285_000);
    expect(exchange).toHaveBeenCalledTimes(4);
    await advance(10_000);
    expect(exchange).toHaveBeenCalledTimes(5);
    await advance(6_000);
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hidden || frame.hasAttribute('inert')).toBe(false);
  });

  it('recovers the fixed page on reconnect but never revives a released grant', async () => {
    const frame = await openFixedPage();
    exchange.mockRejectedValue(new TypeError('Offline'));
    await advance(301_000);
    expect(frame.hidden).toBe(true);
    exchange.mockResolvedValueOnce(Response.json({ expiresAt: Date.now() + 300_000 }));
    await act(async () => window.dispatchEvent(new Event('online')));
    expect(frame.hidden).toBe(false);
    mocks.request.mockRejectedValueOnce(
      new SandboxRequestError('Released', 409, undefined, 'ENVIRONMENT_UNAVAILABLE'),
    );
    await advance(240_000);
    const calls = mocks.request.mock.calls.length;
    await signalPreview(frame, activity(Date.now() + 600_000));
    await act(async () => window.dispatchEvent(new Event('pageshow')));
    await advance(60_000);
    expect(frame.hidden && frame.hasAttribute('inert')).toBe(true);
    expect(mocks.request).toHaveBeenCalledTimes(calls);
  });

  it('keeps a tighter hint received while decoding a longer owner grant', async () => {
    const frame = await openFixedPage();
    const body = Promise.withResolvers<{ expiresAt: number }>();
    const delayed = Response.json({});
    vi.spyOn(delayed, 'json').mockReturnValue(body.promise);
    exchange.mockResolvedValueOnce(delayed);
    await advance(240_000);
    await signalPreview(frame, activity(Date.now() + 100_000));
    await act(async () => body.resolve({ expiresAt: Date.now() + 300_000 }));
    await advance(40_000);
    expect(exchange).toHaveBeenCalledTimes(2);
    // A late short hint can request a check but cannot expire a healthy page.
    exchange.mockRejectedValue(new TypeError('Offline'));
    await signalPreview(frame, activity(Date.now() + 10_000));
    await advance(11_000);
    expect(frame.hidden).toBe(false);
  });

  it('renews a short fixed-page cookie on wake and coalesces simultaneous wake events', async () => {
    const visible = vi.spyOn(document, 'visibilityState', 'get');

    const frame = await openFixedPage();
    await signalPreview(frame, activity(Date.now() + 10_000));
    visible.mockReturnValue('hidden');
    await advance(6_000);
    expect(exchange).not.toHaveBeenCalled();
    visible.mockReturnValue('visible');
    await act(async () => {
      window.dispatchEvent(new Event('pageshow'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await advance(4_001);
    expect(exchange).toHaveBeenCalledOnce();
    expect(frame.hidden || frame.hasAttribute('inert')).toBe(false);
  });

  it.each(['older', 'newer'])(
    'handles %s process input across an owner exchange and pause',
    async (when) => {
      const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

      const render = (inputPaused: boolean) =>
        act(async () =>
          f.root.render(createElement(Harness, { runtime: displayedRuntime, inputPaused })),
        );

      await render(false);
      await f.click();
      const frame = f.host.querySelector('iframe')!;
      await signalPreview(frame, { type: 'openmaic-preview-ready' });
      visible.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await advance(240_001);
      expect(exchange).toHaveBeenCalledOnce();
      await render(true);
      await signalPreview(frame, {
        ...activity(Date.now() + 600_000),
        startedAt: Date.now() - (when === 'older' ? 5_000 : 0),
      });
      await advance(300_000);
      expect(frame.hidden).toBe(when === 'older');
      expect(exchange).toHaveBeenCalledOnce();
    },
  );

  it.each(['earlier', 'same'] as const)(
    'handles the %s deadline from a peer tab without an exchange loop',
    async (cap) => {
      const peers = new Set<Channel>();
      class Channel {
        constructor(readonly name: string) {
          expect(name).not.toContain('#');
          peers.add(this);
        }
        onmessage?: (event: { data: number }) => void;
        postMessage(data: number) {
          for (const peer of peers)
            if (peer !== this && peer.name === this.name)
              setTimeout(() => peer.onmessage?.({ data }), 1);
        }
        close() {
          peers.delete(this);
        }
      }
      vi.stubGlobal('BroadcastChannel', Channel);

      const b = await fixture();

      mockPreviewGrants(cap === 'same' ? 300_000 : 900_000);
      try {
        const first = await openFixedPage();
        mockPreviewGrants(300_000);

        await openFixedPage(b);
        if (cap === 'same') {
          const deadline = Date.now() + 300_000;
          exchange.mockImplementation(async () => Response.json({ expiresAt: deadline }));
          await advance(241_000);
          expect(exchange).toHaveBeenCalledTimes(2);
          return;
        }
        exchange.mockResolvedValueOnce(Response.json({ expiresAt: Date.now() + 340_000 }));
        await advance(240_002);
        expect(exchange).toHaveBeenCalledOnce();
        await b.cleanup();
        await advance(39_998);
        expect(exchange).toHaveBeenCalledTimes(2);
        await advance(60_001);
        expect(first.hidden || first.hasAttribute('inert')).toBe(false);
      } finally {
        if (b.host.isConnected) await b.cleanup();
      }
    },
  );

  it('ignores input from the outgoing fixed document while its replacement loads', async () => {
    const old = await openFixedPage();
    await act(async () =>
      f.root.render(
        createElement(Harness, {
          current: fixedPage,
          automatic: true,
          previewChecksum: 'replacement',
        }),
      ),
    );
    const frames = f.host.querySelectorAll('iframe');
    expect(frames).toHaveLength(2);
    await signalPreview(old, activity(Date.now() + 100_000));
    await signalPreview(frames[1], { type: 'openmaic-preview-ready' });
    await advance(101_000);
    expect(old.isConnected).toBe(false);
    expect(exchange).not.toHaveBeenCalled();
  });
});

it('renews the standalone preview before expiry without replacing its iframe', async () => {
  vi.useFakeTimers();
  const current: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  let grants = 0;
  mocks.request.mockImplementation((_url, input) =>
    input.action === 'frontend'
      ? {
          ...running,
          preview: {
            url: 'https://isolated.example/preview#grant-' + ++grants,
            expiresAt: Date.now() + 300_000,
          },
        }
      : { state: 'running', observedAt: '' },
  );
  const exchange = vi.fn(async () => Response.json({ expiresAt: Date.now() + 300_000 }));
  vi.stubGlobal('fetch', exchange);
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    const src = frame.src;
    expect(frame.hasAttribute('inert')).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(240_000));
    expect(exchange).toHaveBeenCalledOnce();
    expect(exchange.mock.calls[0]).toEqual([
      new URL('https://isolated.example/__openmaic_renew'),
      expect.objectContaining({ body: 'grant-2', credentials: 'include' }),
    ]);
    await act(async () => vi.advanceTimersByTimeAsync(61_000));
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.src).toBe(src);
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(mocks.request.mock.calls.map(([, input]) => input.action)).toEqual([
      'open',
      'frontend',
      'frontend',
    ]);
  } finally {
    await f.cleanup();
  }
});

it('replaces just the standalone frame on compatible publications and ignores obsolete grants', async () => {
  const current: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  let grants = 0;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  mocks.request.mockImplementation(async (_url, input) => {
    if (input.action !== 'frontend') return healthyStatus;
    const grant = ++grants;
    if (grant === 2) await waiting;
    return {
      ...running,
      preview: { ...running.preview, url: 'https://isolated.example/preview#grant-' + grant },
    };
  });
  const f = await fixture();
  const render = (previewChecksum: string, dirty = false) =>
    act(async () =>
      f.root.render(createElement(Harness, { current, automatic: true, previewChecksum, dirty })),
    );
  try {
    await render('blue');
    const first = f.host.querySelector('iframe')!;
    await act(async () => first.dispatchEvent(new Event('load')));
    expect(first.src).toContain('#grant-1');
    await render('blue', true);
    expect(grants).toBe(1);
    await render('purple', true);
    expect(grants).toBe(2);
    expect(f.host.querySelector('iframe')).toBe(first);
    await render('orange', true);
    await act(async () => release());
    const replacement = f.host.querySelectorAll('iframe')[1];
    expect(replacement.src).toContain('#grant-3');
    await act(async () => replacement.dispatchEvent(new Event('load')));
    expect(f.host.querySelector('iframe')).toBe(replacement);
    await f.click();
    await render('blue');
    expect(grants).toBe(3);
    await f.click();
    expect(grants).toBe(4);
    expect(f.host.querySelector('iframe[src$="#grant-4"]')).not.toBeNull();
    expect(mocks.request.mock.calls.map(([, input]) => input.action)).toEqual([
      'open',
      'frontend',
      'frontend',
      'frontend',
      'frontend',
    ]);
  } finally {
    await f.cleanup();
  }
});

it('waits for the first running observation before mounting, and preserves the document across restarts', async () => {
  const current: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  let launch!: (result: ApplicationObservation) => void;
  let start = new Promise<ApplicationObservation>((resolve) => {
    launch = resolve;
  });
  mocks.request.mockImplementation((_url, request) =>
    request.action === 'frontend' ? Promise.resolve(running) : start,
  );
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
    expect(f.host.querySelector('iframe')).toBeNull();
    expect(f.host.querySelector('[role="status"]')?.textContent).toBe('pblV3.application.starting');
    await act(async () => launch({ state: 'running', observedAt: '' }));
    const frame = f.host.querySelector('iframe')!;
    expect(frame.classList.contains('invisible')).toBe(true);
    await act(async () => frame.dispatchEvent(new Event('load')));
    expect(frame.classList.contains('invisible')).toBe(false);
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(f.host.querySelector('[role="status"]')).toBeNull();
    start = new Promise((resolve) => {
      launch = resolve;
    });
    await act(async () =>
      (
        f.host.querySelector('[aria-label="pblV3.application.restart"]') as HTMLButtonElement
      ).click(),
    );
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.classList.contains('invisible')).toBe(false);
    await act(async () => launch({ state: 'running', observedAt: '' }));
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(
      mocks.request.mock.calls.filter(([, input]) => input.action === 'frontend'),
    ).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});
it('retries a failed replacement document without restarting its healthy service', async () => {
  const current: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  let runId = 'original';
  let grants = 0;
  let offline = false;
  let releaseGrant!: () => void;
  const waitingForGrant = new Promise<void>((resolve) => {
    releaseGrant = resolve;
  });
  mocks.request.mockImplementation((_url, { action }) => {
    if (action !== 'frontend') return { ...healthyStatus, runId };
    grants++;
    if (offline) throw new Error('Document grant unavailable');
    const result = {
      ...running,
      preview: { ...running.preview, url: 'https://isolated.example/preview#grant-' + grants },
    };
    return grants === 1 ? result : waitingForGrant.then(() => result);
  });
  const f = await fixture();
  const render = () =>
    act(async () =>
      f.root.render(
        createElement(Harness, {
          current,
          automatic: true,
          runtime: { runId, runState: 'running', sourceSequence: '10', launchPaused: false },
        }),
      ),
    );
  try {
    await render();
    const original = f.host.querySelector('iframe')!;
    await act(async () => original.dispatchEvent(new Event('load')));
    expect(original.hasAttribute('inert')).toBe(false);
    runId = 'replacement';
    offline = true;
    await render();
    expect(f.host.querySelector('[role="alert"]')?.textContent).toBe('Document grant unavailable');
    expect(original.hasAttribute('inert')).toBe(true);
    expect(grants).toBe(3);

    offline = false;
    const reopen = f.host.querySelector<HTMLButtonElement>(
      'header button[aria-label="pblV3.application.reopen"]',
    );
    expect(reopen).not.toBeNull();
    const before = mocks.request.mock.calls.length;
    await act(async () => reopen!.click());
    expect(reopen!.disabled).toBe(true);
    await act(async () => reopen!.click());
    await act(async () => releaseGrant());
    expect(mocks.request.mock.calls.slice(before).map(([, request]) => request.action)).toEqual([
      'frontend',
    ]);
    const replacement = f.host.querySelectorAll('iframe')[1];
    expect(replacement.src).toContain('#grant-4');
    expect(original.hasAttribute('inert')).toBe(true);
    expect(replacement.hasAttribute('inert')).toBe(true);
    await act(async () => replacement.dispatchEvent(new Event('load')));
    expect(f.host.querySelector('iframe')).toBe(replacement);
    expect(replacement.hasAttribute('inert')).toBe(false);
    expect(f.host.querySelector('[role="alert"]')).toBeNull();
    expect(f.host.querySelector('header [aria-label="pblV3.application.restart"]')).not.toBeNull();
    expect(mocks.request.mock.calls.map(([, request]) => request.action)).not.toContain('restart');
  } finally {
    await f.cleanup();
  }
});

it('reopens a visible standalone document from application help without another Java operation', async () => {
  const current: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  let grants = 0;
  mocks.request.mockImplementation((_url, input) =>
    input.action === 'frontend'
      ? {
          ...running,
          preview: {
            url: 'https://isolated.example/preview#grant-' + ++grants,
            expiresAt: Date.now() + 300_000,
          },
        }
      : { state: 'running', observedAt: '' },
  );
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    expect(frame.hasAttribute('inert')).toBe(false);

    const header = f.host.querySelector('header')!;
    expect(header.querySelector('[aria-label="pblV3.application.reopen"]')).toBeNull();
    const help = header.querySelector('details')!;
    await act(async () => help.querySelector('summary')!.click());
    expect(help.open).toBe(true);
    const reopen = help.querySelector('button')!;
    expect(reopen.textContent).toBe('pblV3.application.reopen');
    expect(reopen.disabled).toBe(false);
    await act(async () => reopen.click());
    const replacement = f.host.querySelectorAll('iframe')[1];
    expect(replacement.src).toContain('#grant-2');
    expect(frame.hasAttribute('inert')).toBe(true);
    expect(replacement.hasAttribute('inert')).toBe(true);
    await act(async () => replacement.dispatchEvent(new Event('load')));
    expect(replacement.hasAttribute('inert')).toBe(false);
    expect(mocks.request.mock.calls.map(([, input]) => input.action)).toEqual([
      'open',
      'frontend',
      'frontend',
    ]);
  } finally {
    await f.cleanup();
  }
});
it.each(['ENVIRONMENT_BUSY', 'STUDY_BUSY', 'unknown outcome'])(
  'keeps the standalone page clear of runtime errors during entry (%s)',
  async (reason) => {
    vi.useFakeTimers();
    const current: LearningView = {
      ...view,
      application: { ...view.application!, standaloneFrontend: true },
    };
    const launch = vi.fn().mockResolvedValue({ state: 'running', observedAt: '' });
    if (reason !== 'unknown outcome') {
      for (let i = 0; i < 4; i++)
        launch.mockRejectedValueOnce(
          new SandboxRequestError('Environment busy', 409, 'SANDBOX_CONFLICT', reason),
        );
    } else {
      launch.mockRejectedValueOnce(new Error('Unknown network outcome'));
    }
    mocks.request.mockImplementation((_url, input) =>
      input.action === 'frontend' ? Promise.resolve(running) : launch(input),
    );
    const f = await fixture();
    try {
      await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
      const panel = f.host.querySelector('[data-testid="pbl-application-panel"]')!;
      expect(panel.querySelector('iframe')).toBeNull();
      if (reason !== 'unknown outcome') {
        expect(panel.querySelector('[role="alert"]')).toBeNull();
        expect(panel.querySelector('[role="status"]')?.textContent).toBe(
          'pblV3.application.starting',
        );
        await act(async () => vi.advanceTimersByTimeAsync(2500));
        expect(launch).toHaveBeenCalledTimes(5);
        for (const [input] of launch.mock.calls) expect(input).toEqual(launch.mock.calls[0][0]);
      } else {
        expect(launch).toHaveBeenCalledTimes(1);
        expect(panel.querySelector('[role="alert"]')?.textContent).toBe('Unknown network outcome');
        const reopen = [...panel.querySelectorAll('button')].find(
          (button) => button.textContent === 'pblV3.application.reopen',
        )!;
        await act(async () => reopen.click());
        expect(launch).toHaveBeenCalledTimes(2);
        expect(launch.mock.calls[1][0]).toEqual(launch.mock.calls[0][0]);
      }
      const frame = panel.querySelector('iframe')!;
      await act(async () => frame.dispatchEvent(new Event('load')));
      expect(panel.querySelector('[role="alert"], [role="status"]')).toBeNull();
      expect(frame.hasAttribute('inert')).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
);
it('retries temporary standalone launch failures with the same receipt before mounting', async () => {
  vi.useFakeTimers();
  const current: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  const launch = vi
    .fn()
    .mockRejectedValueOnce(new SandboxRequestError('Temporary failure', 503))
    .mockRejectedValueOnce(new SandboxRequestError('Temporary failure', 502))
    .mockResolvedValue({ state: 'running', observedAt: '' });
  mocks.request.mockImplementation((_url, input) =>
    input.action === 'frontend' ? running : launch(input),
  );
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
    await act(async () => vi.advanceTimersByTimeAsync(2_249));
    expect(f.host.querySelector('iframe')).toBeNull();
    expect(f.host.querySelector('[role="alert"]')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(launch).toHaveBeenCalledTimes(3);
    for (const [input] of launch.mock.calls) expect(input).toEqual(launch.mock.calls[0][0]);
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    expect(frame.hasAttribute('inert')).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it.each(['recovered', 'unavailable'])(
  'rechecks a process-served preview after temporary status failures (%s)',
  async (outcome) => {
    vi.useFakeTimers();
    const unavailable = new SandboxRequestError('Temporary failure', 503);
    mocks.request
      .mockResolvedValueOnce(running)
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable);
    if (outcome === 'recovered') mocks.request.mockResolvedValueOnce(running);
    else mocks.request.mockRejectedValueOnce(unavailable);
    const f = await fixture();
    try {
      await f.click();
      const frame = f.host.querySelector('iframe')!;
      await act(async () =>
        f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
      );
      await act(async () => vi.advanceTimersByTimeAsync(2_249));
      expect(f.host.querySelector('[role="alert"]')).toBeNull();
      expect(frame.hasAttribute('inert')).toBe(false);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(mocks.request.mock.calls.map(([, input]) => input.action)).toEqual([
        'open',
        'status',
        'status',
        'status',
      ]);
      expect(f.host.querySelector('iframe')).toBe(frame);
      expect(f.host.querySelector('[role="alert"]')?.textContent).toBe(
        outcome === 'recovered' ? undefined : 'Temporary failure',
      );
      expect(frame.hasAttribute('inert')).toBe(outcome === 'unavailable');
    } finally {
      await f.cleanup();
    }
  },
);

it.each([true, false])(
  'reuses the replacement receipt after a temporary process preview failure (recovers: %s)',
  async (recovers) => {
    vi.useFakeTimers();
    const temporary = new SandboxRequestError('Temporary failure', 503);
    mocks.request
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce({ ...healthyStatus, sourceChanged: true })
      .mockRejectedValueOnce(temporary)
      .mockRejectedValueOnce(temporary);
    if (recovers) mocks.request.mockResolvedValueOnce({ ...running, runId: 'replacement' });
    else mocks.request.mockRejectedValueOnce(temporary);
    const f = await fixture();
    const render = (sourceSequence: string) =>
      f.root.render(createElement(Harness, { runtime: { sourceSequence, launchPaused: false } }));
    try {
      await act(async () => render('1'));
      await f.click();
      const old = f.host.querySelector('iframe')!;
      await act(async () => render('2'));
      await act(async () => vi.advanceTimersByTimeAsync(2_249));
      expect(f.host.querySelector('[role="alert"]')).toBeNull();
      expect(f.host.querySelector('iframe')).toBe(old);
      expect(old.hasAttribute('inert')).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      const launches = mocks.request.mock.calls.slice(2);
      expect(launches).toHaveLength(3);
      for (const [, request] of launches) {
        expect(request.action).toBe('open');
        expect(request).toEqual(launches[0][1]);
        expect(request.sourceSequence).toBe('2');
      }
      if (recovers) {
        const candidate = f.host.querySelectorAll('iframe')[1];
        await act(async () => candidate.dispatchEvent(new Event('load')));
        expect(f.host.querySelector('iframe')).toBe(candidate);
        expect(candidate.hasAttribute('inert')).toBe(false);
      } else {
        expect(f.host.querySelector('[role="alert"]')?.textContent).toBe('Temporary failure');
        expect(old.hasAttribute('inert')).toBe(true);
      }
    } finally {
      await f.cleanup();
    }
  },
);

it('keeps a running standalone preview usable during a revision status check that hits the study lock', async () => {
  vi.useFakeTimers();
  const current: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  const status = vi
    .fn()
    .mockRejectedValueOnce(
      new SandboxRequestError('Study busy', 409, 'SANDBOX_CONFLICT', 'STUDY_BUSY'),
    )
    .mockResolvedValue({ state: 'running', observedAt: '' });
  mocks.request.mockImplementation((_url, input) =>
    input.action === 'frontend'
      ? running
      : input.action === 'status'
        ? status(input)
        : { state: 'running', observedAt: '' },
  );
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    await act(async () =>
      f.root.render(
        createElement(Harness, { current: { ...current, revision: 1 }, automatic: true }),
      ),
    );
    expect(status).toHaveBeenCalledTimes(1);
    expect(frame.hasAttribute('inert')).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(status).toHaveBeenCalledTimes(2);
    expect(status.mock.calls[1][0]).toEqual(status.mock.calls[0][0]);
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(mocks.request.mock.calls.map(([, input]) => input.action)).not.toContain('restart');
  } finally {
    await f.cleanup();
  }
});
it('defers the first preview grant while a runtime operation holds the workspace', async () => {
  vi.useFakeTimers();
  const current: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  mocks.request.mockImplementation((_url, input) =>
    input.action === 'frontend' ? running : { state: 'running', observedAt: '' },
  );
  const f = await fixture();
  try {
    await act(async () =>
      f.root.render(createElement(Harness, { current, automatic: true, blockedBy: 'command' })),
    );
    expect(f.host.querySelector('iframe')).toBeNull();
    expect(f.host.querySelector('[role="status"]')?.textContent).toBe(
      'pblV3.application.workspaceBusy',
    );
    await act(async () => vi.advanceTimersByTimeAsync(300_000));
    expect(mocks.request).not.toHaveBeenCalled();
    await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
    expect(mocks.request.mock.calls.map(([, input]) => input.action)).toEqual(['open', 'frontend']);
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    expect(frame.hasAttribute('inert')).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it('recovers a stopped preview after an observation conflict after a workspace hold cancels its pending check', async () => {
  vi.useFakeTimers();
  const current: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  const status = vi
    .fn()
    .mockRejectedValueOnce(
      new SandboxRequestError('Application changed', 409, 'SANDBOX_CONFLICT', 'PROGRESS_CHANGED'),
    )
    .mockResolvedValue({ state: 'stopped', observedAt: '' });
  mocks.request.mockImplementation((_url, input) =>
    input.action === 'frontend'
      ? running
      : input.action === 'status'
        ? status(input)
        : { state: 'running', observedAt: '' },
  );
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    const updated = { ...current, revision: 1 };
    await act(async () =>
      f.root.render(createElement(Harness, { current: updated, automatic: true })),
    );
    await act(async () =>
      f.root.render(
        createElement(Harness, { current: updated, automatic: true, blockedBy: 'command' }),
      ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(mocks.request.mock.calls.map(([, input]) => input.action)).toEqual([
      'open',
      'frontend',
      'status',
    ]);
    await act(async () =>
      f.root.render(createElement(Harness, { current: updated, automatic: true })),
    );
    expect(mocks.request.mock.calls.map(([, input]) => input.action)).toEqual([
      'open',
      'frontend',
      'status',
      'status',
      'open',
    ]);
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hasAttribute('inert')).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it.each([false, true])(
  'keeps the document visible through tests and quiz (isolated: %s)',
  async (isolated) => {
    const current: LearningView = {
      ...view,
      application: { ...view.application!, standaloneFrontend: true },
    };
    mocks.request.mockImplementation((_url, input) =>
      input.action === 'frontend'
        ? running
        : { state: input.action === 'status' && !isolated ? 'stopped' : 'running', observedAt: '' },
    );
    const f = await fixture();
    try {
      await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
      const frame = f.host.querySelector('iframe')!;
      await act(async () => frame.dispatchEvent(new Event('load')));
      await act(async () =>
        f.root.render(
          createElement(Harness, {
            current: {
              ...current,
              revision: 1,
              evaluation: {
                id: 'test',
                state: 'running',
                stdout: '',
                stderr: '',
                ...(isolated ? { isolatedSources: true as const } : {}),
              },
            },
            automatic: true,
          }),
        ),
      );
      expect(frame.classList.contains('invisible')).toBe(false);
      expect(frame.hasAttribute('inert')).toBe(!isolated);
      expect(f.host.querySelector('[role="status"]')?.textContent).toBe(
        isolated ? undefined : 'pblV3.application.assessing',
      );
      expect(mocks.request.mock.calls.map(([, input]) => input.action)).toEqual([
        'open',
        'frontend',
      ]);
      await act(async () =>
        f.root.render(
          createElement(Harness, {
            current: {
              ...current,
              revision: 2,
              busy: true,
              role: 'mentor',
              stage: { kind: 'check', checker: 'quiz' } as LearningView['stage'],
              evaluation: null,
            },
            automatic: true,
          }),
        ),
      );
      expect(mocks.request.mock.calls.map(([, input]) => input.action)).toEqual([
        'open',
        'frontend',
        'status',
        ...(isolated ? [] : ['open']),
      ]);
      expect(f.host.querySelector('iframe')).toBe(frame);
      expect(frame.hasAttribute('inert')).toBe(false);
      expect(f.host.querySelector('[role="status"]')).toBeNull();
    } finally {
      await f.cleanup();
    }
  },
);

it('checks readiness without replaying an acknowledged standalone launch', async () => {
  vi.useFakeTimers();
  const current: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  mocks.request.mockImplementation((_url, input) =>
    input.action === 'frontend'
      ? running
      : {
          state: input.action === 'open' ? 'starting' : 'running',
          observedAt: '',
        },
  );
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
    expect(f.host.querySelector('iframe')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(mocks.request.mock.calls.map(([, input]) => input.action)).toEqual([
      'open',
      'status',
      'frontend',
    ]);
    expect(new Set(mocks.request.mock.calls.map(([, input]) => input.id)).size).toBe(3);
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    expect(frame.hasAttribute('inert')).toBe(false);
  } finally {
    await f.cleanup();
  }
});
it('keeps the first standalone preview recoverable after repeated startup timeouts', async () => {
  vi.useFakeTimers();
  const current: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  let state: ApplicationObservation['state'] = 'starting';
  mocks.request.mockImplementation((_url, input) =>
    input.action === 'frontend' ? running : { state, observedAt: '', sourceChanged: false },
  );
  const f = await fixture();
  const reopen = () =>
    [...f.host.querySelectorAll('button')].find(
      (button) => button.textContent === 'pblV3.application.reopen',
    )!;
  try {
    await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(f.host.querySelector('iframe')).toBeNull();
    expect(reopen().disabled).toBe(false);
    await act(async () => reopen().click());
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(f.host.querySelector('iframe')).toBeNull();
    expect(f.host.querySelector('[role="alert"]')?.textContent).toBe(
      'pblV3.application.unavailable',
    );
    expect(reopen().disabled).toBe(false);

    state = 'running';
    await act(async () => reopen().click());
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(
      mocks.request.mock.calls.filter(([, input]) => ['open', 'restart'].includes(input.action)),
    ).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});

it('resumes after the real writer finishes while the same teaching turn is still generating', async () => {
  mocks.request.mockResolvedValue(running);
  const f = await fixture();
  const current = { ...view, busy: true, conversation: sourceWrite };
  try {
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    await act(async () => f.root.render(createElement(Harness, { current, blockedBy: 'command' })));
    expect(frame.hasAttribute('inert')).toBe(true);
    await act(async () => f.root.render(createElement(Harness, { current })));
    expect(mocks.request.mock.calls.map(([, req]) => req.action)).toEqual(['open', 'status']);
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hasAttribute('inert')).toBe(false);
  } finally {
    await f.cleanup();
  }
});
it('leaves the preview usable beside finished turns, whatever tools their history holds', async () => {
  mocks.request.mockResolvedValue(running);
  const f = await fixture();
  try {
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    await act(async () =>
      f.root.render(
        createElement(Harness, {
          current: {
            ...view,
            conversation: [
              {
                ...sourceWrite![0],
                status: 'succeeded',
                parts: [
                  { ...sourceWrite![0].parts[0], status: 'succeeded' },
                  // Earlier conversations can hold calls that no longer exist.
                  { id: 'review', kind: 'tool', action: 'review', status: 'succeeded' },
                ],
              },
            ] as LearningView['conversation'],
          },
        }),
      ),
    );
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  } finally {
    await f.cleanup();
  }
});

it('waits for slow startup with one receipt instead of abandoning the initial automatic preview', async () => {
  vi.useFakeTimers();
  mocks.request.mockResolvedValue({ state: 'starting', observedAt: '' });
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { automatic: true })));
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(f.host.querySelector('[role="alert"]')).toBeNull();
    mocks.request.mockResolvedValue(running);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(f.host.querySelector('iframe')).not.toBeNull();
    const ids = mocks.request.mock.calls.map((call) => call[1].id);
    expect(new Set(ids).size).toBe(1);
  } finally {
    await f.cleanup();
  }
});

it('keeps the saved version interactive through drafts, conversation changes, and isolated tests', async () => {
  const f = await fixture();
  mocks.request.mockResolvedValue(running);
  const runtime = { sourceSequence: '10', launchPaused: false };
  try {
    await act(async () => f.root.render(createElement(Harness, { runtime })));
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    const current = { ...view, revision: 1, busy: true, conversation: sourceWrite };
    await act(async () => f.root.render(createElement(Harness, { current, dirty: true, runtime })));
    expect(f.host.textContent).toContain('pblV3.application.unsaved');
    expect(frame.hasAttribute('inert')).toBe(false);
    await act(async () =>
      f.root.render(
        createElement(Harness, { current, runtime: { ...runtime, launchPaused: true } }),
      ),
    );
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  } finally {
    await f.cleanup();
  }
});
it.each(['ENVIRONMENT_BUSY', 'network'])(
  'reconciles only explicit environment-lock refusals with the same launch receipt (%s)',
  async (reason) => {
    vi.useFakeTimers();
    mocks.request
      .mockRejectedValueOnce(
        reason === 'ENVIRONMENT_BUSY'
          ? new SandboxRequestError('Environment busy', 409, 'SANDBOX_CONFLICT', reason)
          : new Error('Unknown network outcome'),
      )
      .mockResolvedValue(running);
    const f = await fixture();
    try {
      await act(async () => f.root.render(createElement(Harness, { automatic: true })));
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      expect(mocks.request).toHaveBeenCalledTimes(reason === 'ENVIRONMENT_BUSY' ? 2 : 1);
      if (reason === 'ENVIRONMENT_BUSY') {
        expect(mocks.request.mock.calls[1][1]).toEqual(mocks.request.mock.calls[0][1]);
        expect(f.host.querySelector('iframe')).not.toBeNull();
      } else expect(f.host.querySelector('[role="alert"]')).not.toBeNull();
    } finally {
      await f.cleanup();
    }
  },
);
it('keeps the submitted approach inside the existing application help without changing the preview', async () => {
  const f = await fixture();
  try {
    expect(f.host.querySelector('[data-testid="pbl-application-choices"]')).toBeNull();
    await act(async () =>
      f.root.render(
        createElement(Harness, {
          current: {
            ...view,
            application: {
              ...view.application!,
              choices: [
                { id: 'position', label: 'New item position', choice: 'Add at the end' },
                { id: 'deletion', label: 'Deletion rule', choice: 'Delete by displayed number' },
              ],
            },
          },
        }),
      ),
    );
    const help = f.host.querySelector('header details')!;
    const choices = help.querySelector('[data-testid="pbl-application-choices"]')!;
    expect(help.hasAttribute('open')).toBe(false);
    await act(async () => help.querySelector('summary')!.click());
    expect(help.hasAttribute('open')).toBe(true);
    expect(help.textContent).toContain(view.application!.description);
    expect(help.textContent).not.toContain(view.application!.title);
    expect(help.textContent).not.toContain('pblV3.application.notice');
    expect(choices.querySelector('dt')?.textContent).toBe('pblV3.application.yourChoice');
    expect([...choices.querySelectorAll('dd li')].map((item) => item.textContent)).toEqual([
      'Add at the end',
      'Delete by displayed number',
    ]);
    expect(choices.querySelector('button, input, select')).toBeNull();
    expect(mocks.request).not.toHaveBeenCalled();
  } finally {
    await f.cleanup();
  }
});
const healthyStatus = {
  observedAt: '',
  state: 'running',
  runId: 'current-run',
  sourceChanged: false,
} satisfies ApplicationObservation;
const running = {
  ...healthyStatus,
  preview: { url: 'https://isolated.example/preview', expiresAt: Date.now() + 60_000 },
} satisfies ApplicationObservation;
function Harness({
  current = view,
  epoch = 0,
  dirty = false,
  inputPaused = false,
  workbenchEnvironmentId = workbench.environmentId,
  automatic = false,
  previewChecksum,
  blockedBy,
  runtime,
  stoppedApplicationRunIds,
  onFrameSettled,
  connected = true,
}: {
  current?: LearningView;
  epoch?: number;
  dirty?: boolean;
  inputPaused?: boolean;
  workbenchEnvironmentId?: string;
  automatic?: boolean;
  previewChecksum?: string;
  blockedBy?: NonNullable<LearningWorkbench['applicationRuntime']>['blockedBy'];
  runtime?: LearningWorkbench['applicationRuntime'];
  stoppedApplicationRunIds?: string[];
  onFrameSettled?: (ready: boolean) => void;
  connected?: boolean;
}) {
  const preview = useApplicationPreview(
    current,
    {
      ...workbench,
      environmentId: workbenchEnvironmentId,
      epoch,
      stoppedApplicationRunIds,
      applicationRuntime:
        runtime ??
        (blockedBy
          ? { sourceSequence: String(current.revision), blockedBy, launchPaused: true }
          : undefined),
    },
    dirty,
    automatic,
    previewChecksum,
  );
  const { observeConnection } = preview;
  useEffect(() => observeConnection(connected), [observeConnection, connected]);
  return createElement(
    Fragment,
    null,
    createElement(ApplicationPreviewToggle, { preview }),
    createElement(ApplicationPreview, {
      application: current.application!,
      preview,
      inputPaused,
      onFrameSettled,
    }),
  );
}
async function fixture() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let initialDocumentLoaded = false;
  await act(async () => root.render(createElement(Harness)));
  return {
    host,
    root,
    click: async () => {
      await act(async () =>
        (host.querySelector('[data-testid="pbl-application-open"]') as HTMLButtonElement).click(),
      );
      const frame = host.querySelector('iframe');
      if (
        !initialDocumentLoaded &&
        frame &&
        new URL(frame.src).pathname !== '/__openmaic_preview'
      ) {
        initialDocumentLoaded = true;
        await act(async () => frame.dispatchEvent(new Event('load')));
      }
    },
    cleanup: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}
it.each([
  'cancelled',
  'older host',
  'failed',
  'different run',
  'still running',
  'receipt first',
  'failure first',
] as const)('reconciles an open interrupted by a shared build (%s)', async (outcome) => {
  const f = await fixture();
  const opens: string[] = [];
  const stopped = { state: 'stopped', commandState: 'cancelled', observedAt: '' } as const;
  let interruptedId = '';
  let compiling = true;
  let liveRun = 'original';
  let acknowledge!: (value: ApplicationObservation) => void;
  mocks.request.mockImplementation(async (_url, input: { action: string; id: string }) => {
    if (input.action === 'status') {
      return liveRun ? { ...healthyStatus, runId: liveRun } : stopped;
    }
    expect(input.action).toBe('open');
    opens.push(input.id);
    if (opens.length === 2) {
      interruptedId = input.id;
      return new Promise<ApplicationObservation>((resolve) => {
        acknowledge = resolve;
      });
    }
    if (outcome === 'receipt first' && compiling && opens.length > 2) {
      throw new SandboxRequestError(
        'Build owns the workspace',
        409,
        undefined,
        'WORKSPACE_COMMAND_ACTIVE',
      );
    }
    if (input.id === interruptedId) {
      if (outcome === 'failed') return { state: 'failed', commandState: 'failed', observedAt: '' };
      if (outcome !== 'still running') {
        if (outcome === 'older host') return stopped;
        return {
          ...stopped,
          cancelledRunId: outcome === 'different run' ? 'other' : interruptedId,
        };
      }
    }
    liveRun = opens.length === 1 ? 'original' : input.id;
    return {
      ...running,
      runId: liveRun,
      preview: { ...running.preview, url: 'https://isolated.example/' + liveRun },
    };
  });
  const render = (runtime: NonNullable<LearningWorkbench['applicationRuntime']>) =>
    act(async () => f.root.render(createElement(Harness, { automatic: true, runtime })));
  try {
    await render({
      sourceSequence: '0',
      runId: liveRun,
      runState: 'running',
      launchPaused: false,
    });
    const oldFrame = f.host.querySelector('iframe')!;
    await act(async () => oldFrame.dispatchEvent(new Event('load')));
    liveRun = '';
    await render({
      sourceSequence: '1',
      runId: 'original',
      runState: 'cancelled',
      launchPaused: false,
    });
    expect(opens).toHaveLength(2);
    if (outcome === 'receipt first' || outcome === 'failure first') {
      vi.useFakeTimers();
      await act(async () =>
        acknowledge(
          outcome === 'failure first'
            ? { state: 'failed', commandState: 'failed', observedAt: '' }
            : { ...stopped, cancelledRunId: interruptedId },
        ),
      );
      if (outcome === 'failure first') {
        expect(f.host.textContent).toContain('pblV3.application.failed');
        expect(opens).toHaveLength(2);
      } else {
        expect(f.host.querySelector('[role="alert"]')).toBeNull();
        expect(opens).toHaveLength(3);
        expect(opens[2]).not.toBe(interruptedId);
        await act(async () => vi.advanceTimersByTimeAsync(16_000));
        expect(f.host.textContent).toContain('pblV3.application.updating');
        expect(f.host.querySelector('[role="alert"]')).toBeNull();
        compiling = false;
        await act(async () => vi.advanceTimersByTimeAsync(500));
        expect(new Set(opens.slice(2))).toEqual(new Set([opens[2]]));
        expect(oldFrame.hasAttribute('inert')).toBe(true);
        const replacement = f.host.querySelector<HTMLIFrameElement>(
          'iframe[src$="' + liveRun + '"]',
        )!;
        await act(async () => replacement.dispatchEvent(new Event('load')));
        expect(replacement.hasAttribute('inert')).toBe(false);
      }
      return;
    }
    // The workbench may still describe the previous run when the receipt arrives.
    const snapshot =
      outcome === 'older host' || outcome === 'different run'
        ? { runId: interruptedId, runState: 'cancelled' as const }
        : { runId: 'original', runState: 'cancelled' as const };
    await render({ ...snapshot, sourceSequence: '1', blockedBy: 'command', launchPaused: true });
    expect(opens).toHaveLength(2);
    expect(oldFrame.hasAttribute('inert')).toBe(true);
    await render({ ...snapshot, sourceSequence: '1', launchPaused: false });
    const recovered = outcome === 'cancelled' || outcome === 'older host';
    expect(opens[2]).toBe(interruptedId);
    expect(opens).toHaveLength(recovered ? 4 : 3);
    if (recovered) expect(opens[3]).not.toBe(interruptedId);
    await act(async () => acknowledge({ ...healthyStatus, runId: 'original' }));
    if (outcome === 'failed' || outcome === 'different run') {
      expect(f.host.querySelector('[role="alert"]')).not.toBeNull();
      expect(oldFrame.hasAttribute('inert')).toBe(true);
    } else {
      const frame = f.host.querySelector<HTMLIFrameElement>('iframe[src$="' + liveRun + '"]')!;
      await act(async () => frame.dispatchEvent(new Event('load')));
      expect(frame.hasAttribute('inert')).toBe(false);
      expect(f.host.querySelector('[role="alert"]')).toBeNull();
    }
  } finally {
    await f.cleanup();
  }
});

it('finishes one automatic launch under StrictMode without consuming an aborted attempt', async () => {
  mocks.request.mockResolvedValue(running);
  const f = await fixture();
  try {
    await act(async () =>
      f.root.render(createElement(StrictMode, null, createElement(Harness, { automatic: true }))),
    );
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(f.host.querySelector('iframe')).not.toBeNull();
  } finally {
    await f.cleanup();
  }
});
it('reopens an automatic preview after transient unavailability within the same binding', async () => {
  mocks.request.mockResolvedValue(running);
  const f = await fixture();
  const render = (ready: boolean) =>
    f.root.render(
      createElement(Harness, {
        automatic: true,
        current: { ...view, environment: { ...view.environment!, ready } },
      }),
    );
  try {
    await act(async () => render(true));
    expect(mocks.request).toHaveBeenCalledTimes(1);
    await act(async () => render(false));
    expect(f.host.querySelector('iframe')).toBeNull();
    await act(async () => render(true));
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(f.host.querySelector('iframe')).not.toBeNull();
    // A deliberate collapse still wins over automatic recovery.
    await f.click();
    await act(async () => render(false));
    await act(async () => render(true));
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(f.host.querySelector('[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
  } finally {
    await f.cleanup();
  }
});
it('reconciles the same automatic receipt after readiness interrupts a dispatched launch', async () => {
  let finish!: (value: ApplicationObservation) => void;
  let signal!: AbortSignal;
  mocks.request
    .mockImplementationOnce((_url, _body, abort: AbortSignal) => {
      signal = abort;
      return new Promise((resolve) => {
        finish = resolve;
      });
    })
    .mockResolvedValue(running);
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { automatic: true })));
    const request = mocks.request.mock.calls[0][1];
    await act(async () =>
      f.root.render(
        createElement(Harness, {
          automatic: true,
          current: { ...view, environment: { ...view.environment!, ready: false } },
        }),
      ),
    );
    expect(signal.aborted).toBe(true);
    await act(async () => f.root.render(createElement(Harness, { automatic: true })));
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.request.mock.calls[1][1]).toEqual(request);
    const frame = f.host.querySelector('iframe');
    expect(frame).not.toBeNull();
    await act(async () =>
      finish({
        ...running,
        preview: { ...running.preview, url: 'https://isolated.example/stale' },
      }),
    );
    expect(f.host.querySelector('iframe')).toBe(frame);
  } finally {
    await f.cleanup();
  }
});
it('accepts genuine preview readiness while a modal pauses input without relaunching', async () => {
  mocks.request.mockResolvedValue({
    ...running,
    preview: { ...running.preview, url: 'https://isolated.example/__openmaic_preview' },
  });
  const f = await fixture();
  try {
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    const input = vi.spyOn(frame.contentWindow!, 'postMessage');
    const settled = vi.fn();
    await act(async () =>
      f.root.render(createElement(Harness, { inputPaused: true, onFrameSettled: settled })),
    );
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          origin: 'https://isolated.example',
          data: { type: 'openmaic-preview-ready' },
        }),
      ),
    );
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hasAttribute('inert')).toBe(true);
    expect(frame.className).not.toContain('invisible');
    expect(settled).toHaveBeenCalledWith(true);
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          origin: 'https://isolated.example',
          data: { type: 'openmaic-preview-input-request' },
        }),
      ),
    );
    expect(input).toHaveBeenLastCalledWith(
      { type: 'openmaic-preview-input', enabled: false },
      'https://isolated.example',
    );
    await act(async () => f.root.render(createElement(Harness, { inputPaused: false })));
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(input).toHaveBeenLastCalledWith(
      { type: 'openmaic-preview-input', enabled: true },
      'https://isolated.example',
    );
    expect(mocks.request).toHaveBeenCalledTimes(1);
    await act(async () =>
      f.root.render(createElement(Harness, { inputPaused: true, blockedBy: 'command' })),
    );
    await act(async () =>
      f.root.render(createElement(Harness, { inputPaused: false, blockedBy: 'command' })),
    );
    expect(frame.hasAttribute('inert')).toBe(true);
    expect(input).toHaveBeenLastCalledWith(
      { type: 'openmaic-preview-input', enabled: false },
      'https://isolated.example',
    );
  } finally {
    await f.cleanup();
  }
});

it('withholds first-entry readiness for a stopped candidate even if its shell reports ready', async () => {
  mocks.request
    .mockResolvedValueOnce({
      ...running,
      runId: 'first',
      preview: { ...running.preview, url: 'https://isolated.example/__openmaic_preview' },
    })
    .mockImplementationOnce(() => new Promise(() => {}));
  const settled = vi.fn();
  const f = await fixture();
  try {
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    await act(async () =>
      f.root.render(
        createElement(Harness, {
          stoppedApplicationRunIds: ['first'],
          onFrameSettled: settled,
        }),
      ),
    );
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          origin: 'https://isolated.example',
          data: { type: 'openmaic-preview-ready' },
        }),
      ),
    );
    expect(frame.hasAttribute('inert')).toBe(true);
    expect(settled).not.toHaveBeenCalledWith(true);
  } finally {
    await f.cleanup();
  }
});
it('opens a dock immediately and rejects stale results after environment rotation', async () => {
  let resolve!: (value: ApplicationObservation) => void, signal!: AbortSignal;
  mocks.request.mockImplementation((_url, _body, abort: AbortSignal) => {
    signal = abort;
    return new Promise((done) => {
      resolve = done;
    });
  });
  const f = await fixture();
  try {
    await f.click();
    expect(
      f.host.querySelector('[data-testid="pbl-application-panel"]')?.getAttribute('aria-hidden'),
    ).toBe('false');
    expect(f.host.textContent).toContain('pblV3.application.starting');
    expect(f.host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => f.root.render(createElement(Harness, { epoch: 1 })));
    expect(signal.aborted).toBe(true);
    await act(async () => resolve(running));
    expect(f.host.querySelector('iframe')).toBeNull();
    expect(f.host.querySelector('[aria-controls]')?.getAttribute('aria-expanded')).toBe('false');
  } finally {
    await f.cleanup();
  }
});
it('collapse preserves the iframe without stopping, relaunching or exposing it to keyboard navigation', async () => {
  mocks.request.mockResolvedValue(running);
  const f = await fixture();
  try {
    await f.click();
    const frame = f.host.querySelector('iframe');
    expect(frame).not.toBeNull();
    await f.click();
    const panel = f.host.querySelector('[data-testid="pbl-application-panel"]')!;
    expect(panel.hasAttribute('inert')).toBe(true);
    expect(panel.getAttribute('aria-hidden')).toBe('true');
    await f.click();
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(f.host.querySelector('details')?.open).toBe(false);
  } finally {
    await f.cleanup();
  }
});
it.each(['assessment', 'terminal', 'command'] as const)(
  'keeps the document visible while the runtime reports a conflicting %s',
  async (blockedBy) => {
    mocks.request.mockResolvedValue(running);
    const f = await fixture();
    try {
      await f.click();
      const frame = f.host.querySelector('iframe')!;
      await act(async () => f.root.render(createElement(Harness, { blockedBy })));
      expect(frame.hidden).toBe(false);
      expect(frame.hasAttribute('inert')).toBe(true);
      expect(mocks.request).toHaveBeenCalledTimes(1);
      await act(async () => f.root.render(createElement(Harness)));
      expect(f.host.querySelector('iframe')).toBe(frame);
      expect(frame.hasAttribute('inert')).toBe(false);
      expect(mocks.request.mock.calls.map(([, req]) => req.action)).toEqual(['open', 'status']);
    } finally {
      await f.cleanup();
    }
  },
);

it.each(['stopped', 'source-changed'])(
  'refreshes a %s backend automatically, keeping the old document until the new one loads',
  async (kind) => {
    mocks.request
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce({
        ...running,
        preview: undefined,
        state: kind === 'stopped' ? 'stopped' : 'running',
        sourceChanged: kind === 'source-changed',
      })
      .mockResolvedValueOnce({
        ...running,
        preview: { ...running.preview, url: 'https://isolated.example/preview#new' },
      });
    const f = await fixture();
    try {
      await f.click();
      const oldFrame = f.host.querySelector('iframe')!;
      await act(async () => oldFrame.dispatchEvent(new Event('load')));
      await act(async () => f.root.render(createElement(Harness, { blockedBy: 'command' })));
      expect(f.host.querySelector('iframe')).toBe(oldFrame);
      await act(async () =>
        f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
      );
      expect(mocks.request.mock.calls.map((c) => c[1].action)).toEqual([
        'open',
        'status',
        kind === 'stopped' ? 'open' : 'restart',
      ]);
      expect(mocks.request.mock.calls[2][1].revision).toBe(1);
      const frames = f.host.querySelectorAll('iframe');
      expect(frames).toHaveLength(2);
      expect(frames[0]).toBe(oldFrame);
      expect(oldFrame.hasAttribute('inert')).toBe(true);
      const next = frames[1]!;
      expect(next.getAttribute('aria-hidden')).toBe('true');
      await act(async () => next.dispatchEvent(new Event('load')));
      expect(f.host.querySelectorAll('iframe')).toHaveLength(1);
      expect(f.host.querySelector('iframe')).toBe(next);
      expect(next.hasAttribute('inert')).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
);

it.each([
  ['restart', 'collapse', 'running'],
  ['source-change', 'collapse', 'running'],
  ['stopped', 'collapse', 'running'],
  ['restart', 'expiry', 'running'],
  ['restart', 'writer', 'running'],
  ['restart', 'revision', 'running'],
  ['restart', 'error-toggle', 'running'],
  ['restart', 'error-reopen', 'running'],
  ['restart', 'failed-result', 'running'],
])(
  'replaces the retained document after %s dispatch interrupted by %s, with backend %s',
  async (launch, interruption, backend) => {
    if (interruption === 'expiry') vi.useFakeTimers();
    let finish!: (value: ApplicationObservation) => void;
    let reject!: (error: Error) => void;
    let signal!: AbortSignal;
    mocks.request.mockResolvedValueOnce(running);
    if (launch !== 'restart')
      mocks.request.mockResolvedValueOnce({
        state: launch === 'stopped' ? 'stopped' : 'running',
        observedAt: '',
        sourceChanged: launch === 'source-change',
      });
    mocks.request.mockImplementationOnce((_url, _body, abort) => {
      signal = abort;
      return new Promise((resolve, fail) => {
        finish = resolve;
        reject = fail;
      });
    });
    if (interruption === 'revision' || interruption === 'failed-result')
      mocks.request.mockResolvedValueOnce({ state: backend, observedAt: '', sourceChanged: false });
    const replacement = {
      ...running,
      preview: { ...running.preview, url: 'https://isolated.example/replacement' },
    };
    mocks.request.mockImplementationOnce(async () => ({
      ...replacement,
      preview: { ...replacement.preview, expiresAt: Date.now() + 60_000 },
    }));
    const f = await fixture();
    try {
      await f.click();
      const old = f.host.querySelector('iframe')!;
      await act(async () => old.dispatchEvent(new Event('load')));
      const current = launch === 'restart' ? view : { ...view, revision: 1 };
      if (launch === 'restart')
        await act(async () =>
          (
            f.host.querySelector('[aria-label="pblV3.application.restart"]') as HTMLButtonElement
          ).click(),
        );
      else await act(async () => f.root.render(createElement(Harness, { current })));
      if (interruption === 'collapse' || interruption === 'expiry') {
        await f.click();
        expect(signal.aborted).toBe(true);
        if (interruption === 'expiry') {
          const calls = mocks.request.mock.calls.length;
          await act(async () => vi.advanceTimersByTimeAsync(60_001));
          expect(mocks.request).toHaveBeenCalledTimes(calls);
          expect(old.hidden).toBe(true);
        }
        await f.click();
      } else if (interruption === 'writer') {
        await act(async () =>
          f.root.render(createElement(Harness, { current, blockedBy: 'command' })),
        );
        expect(signal.aborted).toBe(true);
        await act(async () => f.root.render(createElement(Harness, { current })));
      } else if (interruption === 'revision') {
        await act(async () =>
          f.root.render(createElement(Harness, { current: { ...current, revision: 2 } })),
        );
        expect(signal.aborted).toBe(true);
      } else {
        if (interruption === 'failed-result')
          await act(async () => finish({ state: 'failed', observedAt: '' }));
        else await act(async () => reject(new Error('Response lost after server dispatch')));
        expect(f.host.querySelector('iframe')).toBe(old);
        expect(old.hasAttribute('inert')).toBe(true);
        if (interruption === 'error-toggle') {
          await f.click();
          await f.click();
        } else
          await act(async () =>
            [...f.host.querySelectorAll('button')]
              .find((button) => button.textContent === 'pblV3.application.reopen')!
              .click(),
          );
      }
      if (interruption !== 'revision' && interruption !== 'failed-result') {
        const dispatched = launch === 'restart' ? 1 : 2;
        expect(mocks.request.mock.calls.at(-1)![1]).toEqual(
          mocks.request.mock.calls[dispatched][1],
        );
      }
      const actions = mocks.request.mock.calls.map((call) => call[1].action);
      expect(actions).toEqual([
        'open',
        ...(launch === 'restart' ? [] : ['status']),
        launch === 'stopped' ? 'open' : 'restart',
        ...(interruption === 'revision' || interruption === 'failed-result'
          ? ['status', 'open']
          : [launch === 'stopped' ? 'open' : 'restart']),
      ]);
      const frames = f.host.querySelectorAll('iframe');
      expect(frames).toHaveLength(2);
      expect(frames[0]).toBe(old);
      expect(old.hasAttribute('inert')).toBe(true);
      // The backend can complete the cancelled request; its late result must not
      // consume the pending replacement or install a second document.
      await act(async () =>
        finish({
          ...running,
          preview: { ...running.preview, url: 'https://isolated.example/cancelled' },
        }),
      );
      expect(f.host.querySelectorAll('iframe')).toHaveLength(2);
      await act(async () => frames[1].dispatchEvent(new Event('load')));
      expect(f.host.querySelectorAll('iframe')).toHaveLength(1);
      expect(f.host.querySelector('iframe')).toBe(frames[1]);
      expect(frames[1].hasAttribute('inert')).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
);

it.each(['running', 'starting', 'changed'])(
  'checks a starting process without losing continuity (%s)',
  async (outcome) => {
    vi.useFakeTimers();
    const starting = {
      state: 'starting',
      runId: running.runId,
      observedAt: '',
      sourceChanged: outcome === 'changed',
    };
    mocks.request.mockResolvedValueOnce(running).mockResolvedValueOnce(starting);
    if (outcome === 'starting') mocks.request.mockResolvedValue(starting);
    else mocks.request.mockResolvedValue(running);
    const f = await fixture();
    try {
      await f.click();
      const old = f.host.querySelector('iframe');
      await act(async () =>
        f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
      );
      await act(async () => vi.advanceTimersByTimeAsync(20_001));
      const actions = mocks.request.mock.calls.map((call) => call[1].action);
      if (outcome === 'changed') expect(actions).toEqual(['open', 'status', 'restart']);
      else {
        expect(actions).toEqual(
          outcome === 'starting'
            ? ['open', ...Array(21).fill('status')]
            : ['open', 'status', 'status'],
        );
        expect(f.host.querySelector('iframe')).toBe(old);
        expect(f.host.querySelectorAll('iframe')).toHaveLength(1);
        expect(f.host.querySelector('[role="alert"]')).toBeNull();
        if (outcome === 'starting') {
          expect(f.host.textContent).toContain('pblV3.application.starting');
          expect(
            [...f.host.querySelectorAll('button')].find(
              (b) => b.textContent === 'pblV3.application.reopen',
            )?.disabled,
          ).toBe(false);
        } else expect(old?.hasAttribute('inert')).toBe(false);
      }
    } finally {
      await f.cleanup();
    }
  },
);

it('stops automatic launch readiness retries at the retained grant deadline', async () => {
  vi.useFakeTimers();
  mocks.request
    .mockResolvedValueOnce({
      ...running,
      preview: { ...running.preview, expiresAt: Date.now() + 750 },
    })
    .mockResolvedValueOnce({ state: 'stopped', observedAt: '' })
    .mockResolvedValue({ state: 'starting', observedAt: '' });
  const f = await fixture();
  try {
    await f.click();
    await act(async () =>
      f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
    );
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(mocks.request.mock.calls.map((c) => c[1].action)).toEqual([
      'open',
      'status',
      'open',
      'open',
    ]);
    expect(f.host.querySelector('iframe')?.hidden).toBe(true);
    expect(f.host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await f.cleanup();
  }
});

it.each([false, true])(
  'checks the latest accepted deadline before accepting a launch result (renewed: %s)',
  async (renewed) => {
    vi.useFakeTimers();
    let finish!: (v: ApplicationObservation) => void;
    mocks.request
      .mockResolvedValueOnce({
        ...running,
        preview: { ...running.preview, expiresAt: Date.now() + 1000 },
      })
      .mockResolvedValueOnce({ state: 'stopped', observedAt: '' })
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            finish = r;
          }),
      );
    const f = await fixture();
    try {
      await f.click();
      const old = f.host.querySelector('iframe')!;
      await act(async () =>
        f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
      );
      await act(async () => vi.advanceTimersByTimeAsync(1001));
      if (renewed)
        await act(async () =>
          window.dispatchEvent(
            new MessageEvent('message', {
              source: old.contentWindow,
              origin: 'https://isolated.example',
              data: { type: 'openmaic-preview-activity', expiresAt: Date.now() + 300000 },
            }),
          ),
        );
      await act(async () =>
        finish({
          ...running,
          preview: {
            ...running.preview,
            url: 'https://isolated.example/replacement',
            expiresAt: Date.now() + 300000,
          },
        }),
      );
      expect(old.hidden).toBe(!renewed);
      expect(f.host.querySelectorAll('iframe')).toHaveLength(renewed ? 2 : 1);
      expect(mocks.request).toHaveBeenCalledTimes(3);
    } finally {
      await f.cleanup();
    }
  },
);

it.each(['ready', 'error', 'timeout'])(
  'retains the old document until authenticated shell readiness (%s)',
  async (outcome) => {
    vi.useFakeTimers();
    const gateway = (suffix: string) => ({
      ...running,
      preview: {
        ...running.preview,
        url: 'https://isolated.example/__openmaic_preview#' + suffix,
        expiresAt: Date.now() + 300000,
      },
    });
    mocks.request
      .mockResolvedValueOnce(gateway('old'))
      .mockResolvedValueOnce({ state: 'stopped', observedAt: '' })
      .mockResolvedValueOnce(gateway('new'));
    const f = await fixture();
    try {
      await f.click();
      const old = f.host.querySelector('iframe')!;
      const post = async (source: Window | null, origin: string, type: string) =>
        act(async () =>
          window.dispatchEvent(new MessageEvent('message', { source, origin, data: { type } })),
        );
      await act(async () => old.dispatchEvent(new Event('load')));
      expect(f.host.querySelector('[aria-label="pblV3.application.newTab"]')).toBeNull();
      await post(old.contentWindow, 'https://isolated.example', 'openmaic-preview-ready');
      await act(async () =>
        f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
      );
      const next = f.host.querySelectorAll('iframe')[1];
      await act(async () => next.dispatchEvent(new Event('load')));
      await post(old.contentWindow, 'https://isolated.example', 'openmaic-preview-ready');
      await post(next.contentWindow, 'https://foreign.example', 'openmaic-preview-ready');
      await post(null, 'https://isolated.example', 'openmaic-preview-ready');
      expect(f.host.querySelectorAll('iframe')).toHaveLength(2);
      if (outcome === 'timeout') await act(async () => vi.advanceTimersByTimeAsync(60001));
      else
        await post(
          next.contentWindow,
          'https://isolated.example',
          outcome === 'ready' ? 'openmaic-preview-ready' : 'openmaic-preview-error',
        );
      expect(f.host.querySelectorAll('iframe')).toHaveLength(outcome === 'ready' ? 1 : 2);
      if (outcome !== 'ready') {
        expect(f.host.querySelector('iframe')).toBe(old);
        expect(f.host.querySelector('[role="alert"]')).not.toBeNull();
        expect(
          [...f.host.querySelectorAll('button')].find(
            (b) => b.textContent === 'pblV3.application.reopen',
          )?.disabled,
        ).toBe(false);

        // The shared assessment stops the candidate before its replacement grant arrives.
        let replace!: (result: ApplicationObservation) => void;
        mocks.request
          .mockResolvedValueOnce({ state: 'stopped', observedAt: '' })
          .mockImplementationOnce(() => new Promise((resolve) => (replace = resolve)));
        const current = { ...view, revision: 2 };
        await act(async () =>
          f.root.render(createElement(Harness, { current, blockedBy: 'assessment' })),
        );
        await act(async () => f.root.render(createElement(Harness, { current })));
        await post(next.contentWindow, 'https://isolated.example', 'openmaic-preview-error');
        expect(f.host.querySelector('[role="alert"]')).toBeNull();
        expect(f.host.querySelector('iframe')).toBe(old);
        expect(old.hasAttribute('inert')).toBe(true);
        await act(async () => replace({ ...gateway('replacement'), runId: 'replacement' }));
        const replacement = f.host.querySelectorAll('iframe')[1];
        await post(replacement.contentWindow, 'https://isolated.example', 'openmaic-preview-error');
        expect(f.host.querySelector('[role="alert"]')?.textContent).toBe(
          'pblV3.application.unavailable',
        );
      }
    } finally {
      await f.cleanup();
    }
  },
);

it('moves paused preview focus out without stealing editor focus or restoring stale focus', async () => {
  mocks.request.mockResolvedValue(running);
  const f = await fixture();
  try {
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    frame.focus();
    await act(async () => f.root.render(createElement(Harness, { blockedBy: 'command' })));
    expect(document.activeElement).toBe(
      f.host.querySelector('[data-testid="pbl-application-panel"]'),
    );
    await act(async () => f.root.render(createElement(Harness)));
    expect(document.activeElement).not.toBe(frame);
    const editor = document.createElement('textarea');
    f.host.append(editor);
    editor.focus();
    await act(async () => f.root.render(createElement(Harness, { blockedBy: 'command' })));
    expect(document.activeElement).toBe(editor);
  } finally {
    await f.cleanup();
  }
});

it.each(['gateway-error', 'direct-error', 'gateway-collapse', 'direct-collapse'])(
  'does not let older candidate readiness erase a newer dispatch intent: %s',
  async (kind) => {
    let reject!: (e: Error) => void;
    const vResult = {
      ...running,
      preview: {
        ...running.preview,
        url: kind.startsWith('gateway')
          ? 'https://isolated.example/__openmaic_preview#V'
          : 'https://isolated.example/V',
      },
    };
    mocks.request
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(vResult)
      .mockImplementationOnce(
        () =>
          new Promise((_r, fail) => {
            reject = fail;
          }),
      );
    mocks.request.mockResolvedValueOnce(running);
    const f = await fixture();
    try {
      await f.click();
      const restart = () =>
        act(async () =>
          (
            f.host.querySelector('[aria-label="pblV3.application.restart"]') as HTMLButtonElement
          ).click(),
        );
      await restart();
      const v = f.host.querySelectorAll('iframe')[1];
      await restart();
      if (kind.startsWith('gateway'))
        await act(async () =>
          window.dispatchEvent(
            new MessageEvent('message', {
              source: v.contentWindow,
              origin: 'https://isolated.example',
              data: { type: 'openmaic-preview-ready' },
            }),
          ),
        );
      else await act(async () => v.dispatchEvent(new Event('load')));
      if (kind.endsWith('error'))
        await act(async () => reject(new Error('new dispatch response lost')));
      await f.click();
      await f.click();
      expect(mocks.request.mock.calls.map((c) => c[1].action)).toEqual([
        'open',
        'restart',
        'restart',
        'restart',
      ]);
    } finally {
      await f.cleanup();
    }
  },
);

it.each([false, true])(
  'retries one exact restart receipt once (already durable: %s)',
  async (durable) => {
    let finish!: (result: ApplicationObservation) => void;
    let launched = 0;
    const receipts = new Set<string>();
    let firstRestart = true;
    mocks.request.mockImplementation((_url, body) => {
      if (body.action === 'restart') {
        if (firstRestart) {
          firstRestart = false;
          if (durable) {
            receipts.add(body.id);
            launched++;
          }
          return new Promise((resolve) => {
            finish = resolve;
          });
        }
        if (!receipts.has(body.id)) {
          receipts.add(body.id);
          launched++;
        }
      }
      return Promise.resolve(running);
    });
    const f = await fixture();
    try {
      await f.click();
      const old = f.host.querySelector('iframe')!;
      await act(async () =>
        (
          f.host.querySelector('[aria-label="pblV3.application.restart"]') as HTMLButtonElement
        ).click(),
      );
      const original = mocks.request.mock.calls[1][1];
      await f.click();
      await f.click();
      expect(mocks.request.mock.calls.map((c) => c[1].action)).toEqual([
        'open',
        'restart',
        'restart',
      ]);
      expect(mocks.request.mock.calls[2][1]).toEqual(original);
      expect(launched).toBe(1);
      expect(f.host.querySelectorAll('iframe')).toHaveLength(2);
      await act(async () => finish(running));
      expect(f.host.querySelectorAll('iframe')).toHaveLength(2);
      expect(f.host.querySelector('iframe')).toBe(old);
      await act(async () => f.host.querySelectorAll('iframe')[1].dispatchEvent(new Event('load')));
      expect(f.host.querySelectorAll('iframe')).toHaveLength(1);
    } finally {
      await f.cleanup();
    }
  },
);

it.each(['revision', 'epoch', 'environment'])(
  'drops an obsolete unresolved restart when %s changes instead of replaying stale input',
  async (change) => {
    mocks.request
      .mockResolvedValueOnce(running)
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue(running);
    const f = await fixture();
    try {
      await f.click();
      await act(async () =>
        (
          f.host.querySelector('[aria-label="pblV3.application.restart"]') as HTMLButtonElement
        ).click(),
      );
      const original = mocks.request.mock.calls[1][1];
      await f.click();
      const replacement = {
        ...view,
        revision: change === 'revision' ? 1 : 0,
        environmentId: change === 'environment' ? 'new-environment' : view.environmentId,
      };
      await act(async () =>
        f.root.render(
          createElement(Harness, {
            current: replacement,
            epoch: change === 'epoch' ? 1 : 0,
            workbenchEnvironmentId: replacement.environmentId!,
          }),
        ),
      );
      await f.click();
      const later = mocks.request.mock.calls.slice(2).map((c) => c[1]);
      expect(later.every((r) => r.id !== original.id)).toBe(true);
      expect(later.at(-1)).toMatchObject({
        action: 'open',
        revision: replacement.revision,
        epoch: change === 'epoch' ? 1 : 0,
        environmentId: replacement.environmentId,
      });
      expect(later.some((r) => r.action === 'restart')).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
);

it('a late ACK for an old request cannot acknowledge a newer unresolved launch', async () => {
  let finishOld!: (r: ApplicationObservation) => void,
    finishNew!: (r: ApplicationObservation) => void;
  mocks.request
    .mockResolvedValueOnce(running)
    .mockImplementationOnce(
      () =>
        new Promise((r) => {
          finishOld = r;
        }),
    )
    .mockResolvedValueOnce(healthyStatus)
    .mockImplementationOnce(
      () =>
        new Promise((r) => {
          finishNew = r;
        }),
    )
    .mockResolvedValue(running);
  const f = await fixture();
  try {
    await f.click();
    await act(async () =>
      (
        f.host.querySelector('[aria-label="pblV3.application.restart"]') as HTMLButtonElement
      ).click(),
    );
    await act(async () =>
      f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
    );
    const newer = mocks.request.mock.calls[3][1];
    await act(async () => finishOld(running));
    await f.click();
    await f.click();
    expect(mocks.request.mock.calls.at(-1)![1]).toEqual(newer);
    await act(async () => finishNew(running));
    expect(f.host.querySelectorAll('iframe')).toHaveLength(2);
  } finally {
    await f.cleanup();
  }
});

it('does not repeat a restart already acknowledged before a cancelled readiness retry', async () => {
  vi.useFakeTimers();
  mocks.request
    .mockResolvedValueOnce(running)
    .mockResolvedValueOnce({ state: 'starting', observedAt: '' })
    .mockResolvedValueOnce(healthyStatus)
    .mockResolvedValueOnce(running);
  const f = await fixture();
  try {
    await f.click();
    await act(async () =>
      (
        f.host.querySelector('[aria-label="pblV3.application.restart"]') as HTMLButtonElement
      ).click(),
    );
    await f.click();
    await f.click();
    expect(mocks.request.mock.calls.map((c) => c[1].action)).toEqual([
      'open',
      'restart',
      'status',
      'open',
    ]);
    await act(async () => vi.advanceTimersByTimeAsync(501));
    expect(mocks.request).toHaveBeenCalledTimes(4);
  } finally {
    await f.cleanup();
  }
});

it('the visible reopen control reinspects changed source after an expired status response', async () => {
  vi.useFakeTimers();
  let finish!: (r: ApplicationObservation) => void;
  mocks.request
    .mockResolvedValueOnce({
      ...running,
      preview: { ...running.preview, expiresAt: Date.now() + 1000 },
    })
    .mockImplementationOnce(
      () =>
        new Promise((r) => {
          finish = r;
        }),
    );
  const f = await fixture();
  try {
    await f.click();
    await act(async () =>
      f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
    );
    await act(async () => vi.advanceTimersByTimeAsync(1001));
    await act(async () => finish({ state: 'running', observedAt: '', sourceChanged: true }));
    mocks.request
      .mockImplementationOnce(
        () =>
          new Promise<ApplicationObservation>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ...running,
        preview: { ...running.preview, expiresAt: Date.now() + 300000 },
      });
    await act(async () =>
      [...f.host.querySelectorAll('button')]
        .find((b) => b.textContent === 'pblV3.application.reopen')!
        .click(),
    );
    expect(f.host.textContent).toContain('common.loading');
    expect(f.host.textContent).not.toContain('pblV3.application.expired');
    expect(f.host.querySelector('iframe')?.hidden).toBe(true);
    await act(async () => finish({ state: 'running', observedAt: '', sourceChanged: true }));
    expect(mocks.request.mock.calls.map((c) => c[1].action)).toEqual([
      'open',
      'status',
      'status',
      'restart',
    ]);
  } finally {
    await f.cleanup();
  }
});

it('does not launch an unopened or collapsed application when background work finishes', async () => {
  mocks.request.mockResolvedValue(running);
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { blockedBy: 'command' })));
    await act(async () => f.root.render(createElement(Harness)));
    expect(mocks.request).not.toHaveBeenCalled();
    await f.click();
    await f.click();
    await act(async () => f.root.render(createElement(Harness, { blockedBy: 'command' })));
    await act(async () => f.root.render(createElement(Harness)));
    expect(mocks.request).toHaveBeenCalledTimes(1);
    await f.click();
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.request.mock.calls[1][1].action).toBe('status');
  } finally {
    await f.cleanup();
  }
});

it('aborts an automatic status check on collapse and never dispatches its late restart', async () => {
  let resolve!: (value: ApplicationObservation) => void;
  mocks.request.mockResolvedValueOnce(running).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const f = await fixture();
  try {
    await f.click();
    const old = f.host.querySelector('iframe');
    await act(async () => f.root.render(createElement(Harness, { blockedBy: 'command' })));
    await act(async () => f.root.render(createElement(Harness)));
    expect(mocks.request).toHaveBeenCalledTimes(2);
    await f.click();
    await act(async () => resolve({ observedAt: '', state: 'stopped' }));
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(f.host.querySelector('iframe')).toBe(old);
    expect(
      f.host.querySelector('[data-testid="pbl-application-panel"]')?.getAttribute('aria-hidden'),
    ).toBe('true');
  } finally {
    await f.cleanup();
  }
});

it('keeps the previous page after failed recovery and retries only on explicit input', async () => {
  mocks.request.mockResolvedValueOnce(running).mockRejectedValueOnce(new Error('Offline'));
  const f = await fixture();
  try {
    await f.click();
    const old = f.host.querySelector('iframe')!;
    await act(async () => f.root.render(createElement(Harness, { blockedBy: 'command' })));
    await act(async () => f.root.render(createElement(Harness)));
    expect(f.host.querySelector('iframe')).toBe(old);
    expect(old.hidden).toBe(false);
    expect(old.hasAttribute('inert')).toBe(true);
    expect(f.host.querySelector('[role="alert"]')?.textContent).toContain('Offline');
    await act(async () => f.root.render(createElement(Harness)));
    expect(mocks.request).toHaveBeenCalledTimes(2);
  } finally {
    await f.cleanup();
  }
});

it.each(['epoch', 'environment', 'unavailable'])(
  'discards retained documents and ignores in-flight refreshes when %s changes',
  async (kind) => {
    let resolve!: (value: ApplicationObservation) => void;
    mocks.request.mockResolvedValueOnce(running).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const f = await fixture();
    try {
      await f.click();
      await act(async () => f.root.render(createElement(Harness, { blockedBy: 'command' })));
      await act(async () => f.root.render(createElement(Harness)));
      await act(async () =>
        f.root.render(
          createElement(Harness, {
            epoch: kind === 'epoch' ? 1 : 0,
            current: {
              ...view,
              environmentId: kind === 'environment' ? 'new' : view.environmentId,
              environment:
                kind === 'unavailable' ? { state: 'destroyed', ready: false } : view.environment,
            },
          }),
        ),
      );
      await act(async () => resolve(running));
      expect(f.host.querySelector('iframe')).toBeNull();
      expect(mocks.request).toHaveBeenCalledTimes(2);
    } finally {
      await f.cleanup();
    }
  },
);

it.each(['study', 'environment', 'epoch'])(
  'does not transfer queued recovery to a replacement %s that is already ready',
  async (kind) => {
    mocks.request.mockResolvedValue(running);
    const f = await fixture();
    try {
      await f.click();
      await act(async () => f.root.render(createElement(Harness, { blockedBy: 'command' })));
      const replacement = {
        ...view,
        id: kind === 'study' ? 'replacement-study' : view.id,
        environmentId: kind === 'environment' ? 'replacement-environment' : view.environmentId,
        revision: 1,
      };
      await act(async () =>
        f.root.render(
          createElement(Harness, {
            current: replacement,
            epoch: kind === 'epoch' ? 1 : 0,
            workbenchEnvironmentId: replacement.environmentId!,
          }),
        ),
      );
      expect(mocks.request).toHaveBeenCalledTimes(1);
      expect(f.host.querySelector('iframe')).toBeNull();
      expect(f.host.querySelector('[aria-controls]')?.getAttribute('aria-expanded')).toBe('false');
      await f.click();
      expect(mocks.request).toHaveBeenCalledTimes(2);
      expect(mocks.request.mock.calls[1][1]).toMatchObject({
        action: 'open',
        studyId: replacement.id,
        environmentId: replacement.environmentId,
        epoch: kind === 'epoch' ? 1 : 0,
      });
      expect(f.host.querySelector('iframe')).not.toBeNull();
    } finally {
      await f.cleanup();
    }
  },
);

it.each(['running', 'stopped', 'source-changed'])(
  'ignores a pending %s status response after moving to a ready replacement epoch',
  async (state) => {
    let finish!: (observation: ApplicationObservation) => void;
    let signal!: AbortSignal;
    mocks.request.mockResolvedValueOnce(running).mockImplementationOnce((_url, _body, abort) => {
      signal = abort;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const f = await fixture();
    try {
      await f.click();
      await act(async () =>
        f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
      );
      await act(async () =>
        f.root.render(createElement(Harness, { current: { ...view, revision: 2 }, epoch: 1 })),
      );
      expect(signal.aborted).toBe(true);
      await act(async () =>
        finish({
          state: state === 'stopped' ? 'stopped' : 'running',
          observedAt: '',
          sourceChanged: state === 'source-changed',
        }),
      );
      expect(mocks.request).toHaveBeenCalledTimes(2);
      expect(f.host.querySelector('iframe')).toBeNull();
      expect(f.host.querySelector('[aria-controls]')?.getAttribute('aria-expanded')).toBe('false');
    } finally {
      await f.cleanup();
    }
  },
);

it('closes an old pending new-tab ticket after the epoch changes without navigating it', async () => {
  const replace = vi.fn(),
    close = vi.fn();
  const popup = {
    location: { replace },
    close,
    opener: window,
    document: document.implementation.createHTMLDocument(),
  };
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  let finish!: (observation: ApplicationObservation) => void;
  mocks.request.mockResolvedValueOnce(running).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const f = await fixture();
  try {
    await f.click();
    await act(async () =>
      (
        f.host.querySelector('[aria-label="pblV3.application.newTab"]') as HTMLButtonElement
      ).click(),
    );
    await act(async () => f.root.render(createElement(Harness, { epoch: 1 })));
    await act(async () => finish(running));
    expect(close).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(f.host.querySelector('iframe')).toBeNull();
  } finally {
    await f.cleanup();
  }
});

it('checks the latest saved revision even when a short write finishes between busy snapshots', async () => {
  mocks.request.mockResolvedValue(running);
  const f = await fixture();
  try {
    await f.click();
    const old = f.host.querySelector('iframe');
    await act(async () =>
      f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
    );
    expect(f.host.querySelector('iframe')).toBe(old);
    expect(mocks.request.mock.calls[1][1]).toMatchObject({ action: 'status', revision: 1 });
    await act(async () =>
      f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
    );
    expect(mocks.request).toHaveBeenCalledTimes(2);
  } finally {
    await f.cleanup();
  }
});
const displayedRuntime = {
  runId: running.runId,
  runState: 'running' as const,
  sourceSequence: '18',
  launchPaused: false,
};

it.each(['confirmed', 'old-host', 'replaced-run', 'collapsed', 'covered', 'expired'] as const)(
  'refreshes only the current visible process document (%s)',
  async (outcome) => {
    vi.useFakeTimers();
    const deadline = Date.now() + 300_000;
    const grant = { url: 'https://isolated.example/preview#initial', expiresAt: deadline };
    mocks.request.mockResolvedValueOnce({ ...running, preview: grant });
    const exchange = vi.fn(async () => Response.json({ expiresAt: Date.now() + 300_000 }));
    vi.stubGlobal('fetch', exchange);
    const f = await fixture();
    try {
      await act(async () => f.root.render(createElement(Harness, { runtime: displayedRuntime })));
      await f.click();
      const frame = f.host.querySelector('iframe')!;
      const result = Promise.withResolvers<ApplicationObservation>();
      mocks.request.mockImplementationOnce(() => result.promise);
      await act(async () => vi.advanceTimersByTimeAsync(240_000));
      expect(mocks.request.mock.calls[1]).toEqual([
        'renew',
        expect.objectContaining({ action: 'renew', runId: running.runId, sourceSequence: '18' }),
        expect.any(AbortSignal),
      ]);
      if (outcome === 'collapsed') await f.click();
      if (outcome === 'covered')
        await act(async () =>
          f.root.render(createElement(Harness, { runtime: displayedRuntime, inputPaused: true })),
        );
      if (outcome === 'expired') await act(async () => vi.advanceTimersByTimeAsync(60_001));
      await act(async () => {
        if (outcome === 'old-host')
          result.reject(new SandboxRequestError('unsupported action', 400));
        else
          result.resolve({
            ...running,
            runId: outcome === 'replaced-run' ? 'replacement' : running.runId,
            preview: {
              url: 'https://isolated.example/preview#fresh',
              expiresAt: Date.now() + 300_000,
            },
          });
      });
      await act(async () => vi.advanceTimersByTimeAsync(60_001));
      expect(exchange).toHaveBeenCalledTimes(outcome === 'confirmed' ? 1 : 0);
      expect(f.host.querySelector('iframe')).toBe(frame);
      expect(frame.src).toBe(grant.url);
      expect(frame.hidden).toBe(outcome !== 'confirmed');
      expect(mocks.request.mock.calls.map(([, body]) => body.action)).toEqual(['open', 'renew']);
    } finally {
      await f.cleanup();
    }
  },
);

it('retains the same interactive page past thirty minutes and stops renewing when its environment is released', async () => {
  vi.useFakeTimers();
  let released = false;
  mocks.request.mockImplementation(async (_url, body) => {
    if (released)
      throw new SandboxRequestError(
        'Released environment',
        409,
        undefined,
        'ENVIRONMENT_UNAVAILABLE',
      );
    return {
      ...running,
      preview: {
        url: 'https://isolated.example/preview#' + body.id,
        expiresAt: Date.now() + 15 * 60_000,
      },
    };
  });
  const exchange = vi.fn(async () => Response.json({ expiresAt: Date.now() + 15 * 60_000 }));
  vi.stubGlobal('fetch', exchange);
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { runtime: displayedRuntime })));
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    const src = frame.src;
    const project = frame.contentDocument!;
    project.write('<!doctype html><input>');
    project.close();
    const input = project.querySelector('input')!;
    input.value = 'draft';
    input.focus();
    await act(async () => vi.advanceTimersByTimeAsync(14 * 60_000 - 1));
    expect(exchange).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(exchange).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(16 * 60_000 + 1));
    expect(exchange).toHaveBeenCalledTimes(2);
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.src).toBe(src);
    expect(frame.hidden).toBe(false);
    expect(frame.contentDocument!.activeElement).toBe(input);
    expect(input.value).toBe('draft');
    released = true;
    await act(async () => vi.advanceTimersByTimeAsync(15 * 60_000));
    expect(exchange).toHaveBeenCalledTimes(2);
    expect(frame.hidden).toBe(true);
    expect(mocks.request.mock.calls.map(([, body]) => body.action)).toEqual([
      'open',
      'renew',
      'renew',
      'renew',
    ]);
  } finally {
    await f.cleanup();
  }
});

it('schedules from the effective gateway deadline and ignores the old readiness deadline after renewal', async () => {
  vi.useFakeTimers();
  const origin = 'https://isolated.example';
  const grant = { url: origin + '/__openmaic_preview#initial', expiresAt: Date.now() + 300_000 };
  const firstDeadline = Date.now() + 100_000;
  mocks.request.mockResolvedValueOnce({ ...running, preview: grant });
  mocks.request.mockImplementationOnce(async () => ({
    ...running,
    preview: {
      ...grant,
      url: origin + '/__openmaic_preview#fresh',
      expiresAt: Date.now() + 300_000,
    },
  }));
  const exchange = vi.fn(async () => Response.json({ expiresAt: Date.now() + 300_000 }));
  vi.stubGlobal('fetch', exchange);
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { runtime: displayedRuntime })));
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    const ready = () =>
      act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: frame.contentWindow,
            origin,
            data: { type: 'openmaic-preview-ready', expiresAt: firstDeadline },
          }),
        );
      });
    await ready();
    await act(async () => vi.advanceTimersByTimeAsync(40_000));
    expect(exchange).toHaveBeenCalledOnce();
    await ready();
    await act(async () => vi.advanceTimersByTimeAsync(60_001));
    expect(frame.hidden).toBe(false);
    expect(mocks.request.mock.calls.map(([, body]) => body.action)).toEqual(['open', 'renew']);
  } finally {
    await f.cleanup();
  }
});
it('refreshes an uncovered process page before its remaining ten seconds expire', async () => {
  vi.useFakeTimers();
  const deadline = Date.now() + 300_000;
  const grant = { ...running.preview, expiresAt: deadline };
  mocks.request
    .mockResolvedValueOnce({ ...running, preview: grant })
    .mockImplementation(async () => ({
      ...running,
      preview: { ...grant, expiresAt: Date.now() + 300_000 },
    }));
  // The environment can cap a new grant well below the requested lifetime.
  let effectiveDeadline = deadline + 20_000;
  const exchange = vi.fn(async () => Response.json({ expiresAt: ++effectiveDeadline }));
  vi.stubGlobal('fetch', exchange);
  const f = await fixture();
  const render = (inputPaused: boolean) =>
    act(async () =>
      f.root.render(createElement(Harness, { runtime: displayedRuntime, inputPaused })),
    );
  try {
    await render(false);
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    await render(true);
    await act(async () => vi.advanceTimersByTimeAsync(290_000));
    expect(exchange).not.toHaveBeenCalled();
    await render(false);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(exchange).toHaveBeenCalledOnce();
    expect(mocks.request.mock.calls.map(([, body]) => body.action)).toEqual(['open', 'renew']);
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hidden).toBe(false);
    // A millisecond of extra gateway access must not trigger back-to-back renewals.
    await act(async () => vi.advanceTimersByTimeAsync(4999));
    expect(exchange).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(exchange).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(exchange).toHaveBeenCalledTimes(2);
  } finally {
    await f.cleanup();
  }
});

it('does not refresh a process document that never confirmed readiness', async () => {
  vi.useFakeTimers();
  mocks.request.mockResolvedValue({
    ...running,
    preview: {
      url: 'https://isolated.example/__openmaic_preview#initial',
      expiresAt: Date.now() + 300_000,
    },
  });
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { runtime: displayedRuntime })));
    await f.click();
    await act(async () => vi.advanceTimersByTimeAsync(300_001));
    expect(mocks.request.mock.calls.map(([, body]) => body.action)).toEqual(['open']);
    expect(f.host.querySelector('iframe')?.hidden).toBe(true);
  } finally {
    await f.cleanup();
  }
});

it('expires access even while collapsed and renews only through an explicit open', async () => {
  vi.useFakeTimers();
  mocks.request.mockResolvedValue({
    ...running,
    preview: { ...running.preview, expiresAt: Date.now() + 1000 },
  });
  const f = await fixture();
  try {
    await f.click();
    await f.click();
    await act(async () => vi.advanceTimersByTimeAsync(1001));
    expect(f.host.querySelector('iframe')?.hidden).toBe(true);
    mocks.request.mockResolvedValue(running);
    await f.click();
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(f.host.querySelector('iframe')).not.toBeNull();
  } finally {
    await f.cleanup();
  }
});

it.each(['before-work', 'during-work'])(
  'requires explicit reopen when an open preview expires %s',
  async (timing) => {
    vi.useFakeTimers();
    mocks.request.mockResolvedValueOnce({
      ...running,
      preview: { ...running.preview, expiresAt: Date.now() + 1000 },
    });
    const f = await fixture();
    try {
      await f.click();
      if (timing === 'before-work') await act(async () => vi.advanceTimersByTimeAsync(1001));
      await act(async () => f.root.render(createElement(Harness, { blockedBy: 'command' })));
      if (timing === 'during-work') await act(async () => vi.advanceTimersByTimeAsync(1001));
      await act(async () =>
        f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
      );
      expect(mocks.request).toHaveBeenCalledTimes(1);
      expect(f.host.querySelector('iframe')?.hidden).toBe(true);
      expect(f.host.textContent).toContain('pblV3.application.expired');
      if (timing === 'before-work') await f.click();
      mocks.request.mockResolvedValueOnce({ state: 'running', observedAt: '' });
      mocks.request.mockResolvedValueOnce({
        ...running,
        preview: { ...running.preview, expiresAt: Date.now() + 60_000 },
      });
      const reopen = [...f.host.querySelectorAll('button')].find(
        (button) => button.textContent === 'pblV3.application.reopen',
      )!;
      if (timing === 'before-work') await f.click();
      else await act(async () => reopen.click());
      expect(mocks.request.mock.calls.map((call) => call[1].action)).toEqual([
        'open',
        'status',
        'open',
      ]);
      expect(f.host.querySelector('iframe')?.hidden).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
);

it.each(['running', 'stopped', 'source-changed'])(
  'does not mint a ticket if the grant expires while checking a %s application',
  async (state) => {
    vi.useFakeTimers();
    let finish!: (observation: ApplicationObservation) => void;
    mocks.request
      .mockResolvedValueOnce({
        ...running,
        preview: { ...running.preview, expiresAt: Date.now() + 1000 },
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const f = await fixture();
    try {
      await f.click();
      await act(async () =>
        f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
      );
      await act(async () => vi.advanceTimersByTimeAsync(1001));
      await act(async () =>
        finish({
          observedAt: '',
          state: state === 'stopped' ? 'stopped' : 'running',
          sourceChanged: state === 'source-changed',
        }),
      );
      expect(mocks.request.mock.calls.map((call) => call[1].action)).toEqual(['open', 'status']);
      expect(f.host.querySelector('iframe')?.hidden).toBe(true);
      expect(f.host.textContent).toContain('pblV3.application.expired');
    } finally {
      await f.cleanup();
    }
  },
);

it('retains a late accepted renewal while automatic status inspection is pending', async () => {
  vi.useFakeTimers();
  let finish!: (observation: ApplicationObservation) => void;
  mocks.request
    .mockResolvedValueOnce({
      ...running,
      preview: { ...running.preview, expiresAt: Date.now() + 1000 },
    })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
  const f = await fixture();
  try {
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    await act(async () =>
      f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
    );
    await act(async () => vi.advanceTimersByTimeAsync(1001));
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          origin: 'https://isolated.example',
          data: { type: 'openmaic-preview-activity', expiresAt: Date.now() + 300_000 },
        }),
      ),
    );
    await act(async () => finish(healthyStatus));
    expect(mocks.request.mock.calls.map((call) => call[1].action)).toEqual(['open', 'status']);
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hidden).toBe(false);
    expect(frame.hasAttribute('inert')).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(frame.hidden).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it('hides the old application as soon as the study changes environment, before workbench refresh arrives', async () => {
  mocks.request.mockResolvedValue(running);
  const f = await fixture();
  try {
    await f.click();
    expect(f.host.querySelector('iframe')).not.toBeNull();
    await act(async () =>
      f.root.render(createElement(Harness, { current: { ...view, environmentId: 'replacement' } })),
    );
    expect(f.host.querySelector('iframe')).toBeNull();
    expect(
      (f.host.querySelector('[data-testid="pbl-application-open"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  } finally {
    await f.cleanup();
  }
});

it('keeps the same iframe through a verified activity renewal and expires after subsequent idle', async () => {
  vi.useFakeTimers();
  const expiresAt = Date.now() + 60_000;
  mocks.request.mockResolvedValue({ ...running, preview: { ...running.preview, expiresAt } });
  const f = await fixture();
  try {
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    const message = { type: 'openmaic-preview-activity', expiresAt: Date.now() + 300_000 };
    // Neither another window nor an unrelated origin may alter the local timer.
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', { origin: 'https://isolated.example', data: message }),
      ),
    );
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          origin: 'https://foreign.example',
          data: message,
        }),
      ),
    );
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          origin: 'https://isolated.example',
          data: message,
        }),
      ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(60_001));
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(mocks.request).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(240_000));
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hidden).toBe(true);
    expect(frame.hasAttribute('inert')).toBe(true);
  } finally {
    await f.cleanup();
  }
});

it.each([false, true])(
  'reconciles the embedded process after a new-tab open (replaced: %s)',
  async (replaced) => {
    const replace = vi.fn(),
      close = vi.fn();
    const popup = {
      location: { replace },
      close,
      opener: window,
      document: document.implementation.createHTMLDocument(),
    };
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const inTab = {
      ...running,
      runId: replaced ? 'replacement' : running.runId,
      preview: { ...running.preview, url: 'https://isolated.example/preview#fresh-ticket' },
    };
    mocks.request
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(inTab)
      .mockResolvedValue(inTab);
    const f = await fixture();
    try {
      await f.click();
      const frame = f.host.querySelector('iframe');
      await act(async () =>
        (
          f.host.querySelector('[aria-label="pblV3.application.newTab"]') as HTMLButtonElement
        ).click(),
      );
      expect(replace).toHaveBeenCalledWith('https://isolated.example/preview#fresh-ticket');
      expect(f.host.querySelector('iframe')).toBe(frame);
      expect(close).not.toHaveBeenCalled();
      expect(mocks.request.mock.calls.map(([, request]) => request.action)).toEqual(
        replaced ? ['open', 'open', 'status', 'open'] : ['open', 'open'],
      );
      expect(frame?.hasAttribute('inert')).toBe(replaced);
    } finally {
      await f.cleanup();
      open.mockRestore();
    }
  },
);

it('retains the unchanged embedded document after collapsing a pending new-tab open', async () => {
  const replace = vi.fn(),
    close = vi.fn();
  const popup = {
    location: { replace },
    close,
    opener: window,
    document: document.implementation.createHTMLDocument(),
  };
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  let finish!: (observation: ApplicationObservation) => void;
  mocks.request
    .mockResolvedValueOnce(running)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(healthyStatus);
  const f = await fixture();
  try {
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    await act(async () =>
      (
        f.host.querySelector('[aria-label="pblV3.application.newTab"]') as HTMLButtonElement
      ).click(),
    );
    await f.click();
    await act(async () => finish(running));
    await f.click();
    expect(close).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
    expect(mocks.request.mock.calls.map((call) => call[1].action)).toEqual([
      'open',
      'open',
      'status',
    ]);
    expect(f.host.querySelectorAll('iframe')).toHaveLength(1);
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hasAttribute('inert')).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it.each(['foreign-origin', 'other-window', 'out-of-range deadline'])(
  'does not renew the display deadline from %s',
  async (kind) => {
    vi.useFakeTimers();
    mocks.request.mockResolvedValue({
      ...running,
      preview: { ...running.preview, expiresAt: Date.now() + 60_000 },
    });
    const f = await fixture();
    try {
      await f.click();
      const frame = f.host.querySelector('iframe')!;
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      await act(async () =>
        window.dispatchEvent(
          new MessageEvent('message', {
            source: kind === 'other-window' ? null : frame.contentWindow,
            origin:
              kind === 'foreign-origin' ? 'https://foreign.example' : 'https://isolated.example',
            data: {
              type: 'openmaic-preview-activity',
              expiresAt: Date.now() + 15 * 60_000 + (kind === 'out-of-range deadline' ? 1 : 0),
            },
          }),
        ),
      );
      await act(async () => vi.advanceTimersByTimeAsync(30_001));
      expect(frame.hidden).toBe(true);
    } finally {
      await f.cleanup();
    }
  },
);

it('accepts a confirmed renewal arriving after local expiry without remounting the iframe', async () => {
  vi.useFakeTimers();
  mocks.request.mockResolvedValue({
    ...running,
    preview: { ...running.preview, expiresAt: Date.now() + 1000 },
  });
  const f = await fixture();
  try {
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    const source = frame.contentWindow;
    await act(async () => vi.advanceTimersByTimeAsync(1001));
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hidden).toBe(true);
    expect(frame.hasAttribute('inert')).toBe(true);
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source,
          origin: 'https://isolated.example',
          data: { type: 'openmaic-preview-activity', expiresAt: Date.now() + 15 * 60_000 },
        }),
      ),
    );
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.contentWindow).toBe(source);
    expect(frame.hidden).toBe(false);
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  } finally {
    await f.cleanup();
  }
});

it('does not let an already queued old timeout expire a newly renewed grant', async () => {
  vi.useFakeTimers();
  const timers = vi.spyOn(globalThis, 'setTimeout');
  mocks.request.mockResolvedValue({
    ...running,
    preview: { ...running.preview, expiresAt: Date.now() + 1000 },
  });
  const f = await fixture();
  try {
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    const oldTimeout = timers.mock.calls.find((c) => c[1] === 1000)![0] as () => void;
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          origin: 'https://isolated.example',
          data: { type: 'openmaic-preview-activity', expiresAt: Date.now() + 300_000 },
        }),
      ),
    );
    await act(async () => oldTimeout());
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hidden).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it.each(['ready', 'still-starting', 'rotated', 'failed'])(
  'reuses a new-tab launch receipt while startup is %s',
  async (status) => {
    vi.useFakeTimers();
    const replace = vi.fn(),
      close = vi.fn();
    const popup = {
      location: { replace },
      close,
      opener: window,
      document: document.implementation.createHTMLDocument(),
    };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    mocks.request
      .mockResolvedValueOnce(running)
      .mockResolvedValue({ ...running, state: 'starting', preview: undefined });
    const f = await fixture();
    try {
      await f.click();
      const frame = f.host.querySelector('iframe');
      if (status === 'ready')
        mocks.request
          .mockResolvedValueOnce({ ...running, state: 'starting', preview: undefined })
          .mockResolvedValueOnce({
            ...running,
            preview: { ...running.preview, url: 'https://isolated.example/preview#ready' },
          });
      if (status === 'failed')
        mocks.request
          .mockResolvedValueOnce({ ...running, state: 'starting', preview: undefined })
          .mockRejectedValueOnce(new Error('Startup failed'));
      await act(async () =>
        (
          f.host.querySelector('[aria-label="pblV3.application.newTab"]') as HTMLButtonElement
        ).click(),
      );
      expect(close).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      if (status === 'rotated')
        await act(async () => f.root.render(createElement(Harness, { epoch: 1 })));
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      const calls = mocks.request.mock.calls.slice(1);
      for (const [, input] of calls) expect(input).toEqual(calls[0][1]);
      if (status === 'ready') {
        expect(replace).toHaveBeenCalledWith('https://isolated.example/preview#ready');
        expect(close).not.toHaveBeenCalled();
      } else {
        expect(replace).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledTimes(1);
      }
      if (status === 'rotated') expect(calls).toHaveLength(1);
      else {
        expect(f.host.querySelector('iframe')).toBe(frame);
        if (status === 'still-starting' || status === 'failed')
          expect(f.host.querySelector('[role="alert"]')?.textContent).toBeTruthy();
      }
    } finally {
      await f.cleanup();
    }
  },
);

it.each(['auth', 'timeout'])(
  'automatically replaces the first standalone grant after %s, then allows manual recovery',
  async (mode) => {
    vi.useFakeTimers();
    const current: LearningView = {
      ...view,
      application: { ...view.application!, standaloneFrontend: true },
    };
    let grants = 0;
    mocks.request.mockImplementation((_url, input) =>
      input.action === 'frontend'
        ? {
            ...running,
            preview: {
              url: 'https://isolated.example/__openmaic_preview#grant-' + ++grants,
              expiresAt: Date.now() + 300_000,
            },
          }
        : { state: 'running', observedAt: '' },
    );
    const f = await fixture();
    const fail = async (frame: HTMLIFrameElement) => {
      if (mode === 'timeout') await act(async () => vi.advanceTimersByTimeAsync(15_000));
      else
        await act(async () =>
          window.dispatchEvent(
            new MessageEvent('message', {
              source: frame.contentWindow,
              origin: 'https://isolated.example',
              data: { type: 'openmaic-preview-error' },
            }),
          ),
        );
    };
    try {
      await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
      const first = f.host.querySelector('iframe')!;
      await fail(first);
      const second = f.host.querySelector('iframe')!;
      expect(second.src).toContain('#grant-2');
      expect(f.host.querySelector('[role="alert"]')).toBeNull();
      await fail(second);
      expect(f.host.querySelector('[role="alert"]')?.textContent).toBe(
        'pblV3.application.unavailable',
      );
      const retry = [...f.host.querySelectorAll('button')].find(
        (button) => button.textContent === 'pblV3.application.reopen',
      )!;
      expect(retry.disabled).toBe(false);
      await act(async () => retry.click());
      expect(f.host.querySelector('iframe')?.src).toContain('#grant-3');
      expect(mocks.request.mock.calls.map(([, input]) => input.action)).toEqual([
        'open',
        'frontend',
        'frontend',
        'frontend',
      ]);
    } finally {
      await f.cleanup();
    }
  },
);

it.each(['auth', 'timeout', 'reopen after a revision'])(
  'recovers the initial document and keeps it after successful readiness (%s)',
  async (mode) => {
    vi.useFakeTimers();
    const first = {
      ...running,
      preview: {
        ...running.preview,
        url: 'https://isolated.example/__openmaic_preview#first',
        expiresAt: Date.now() + 300_000,
      },
    };
    const second = {
      ...first,
      preview: { ...first.preview, url: 'https://isolated.example/__openmaic_preview#second' },
    };
    mocks.request
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(healthyStatus)
      .mockResolvedValueOnce(second);
    const f = await fixture();
    const signal = async (frame: HTMLIFrameElement, type: string) =>
      act(async () =>
        window.dispatchEvent(
          new MessageEvent('message', {
            source: frame.contentWindow,
            origin: 'https://isolated.example',
            data: { type },
          }),
        ),
      );
    try {
      await f.click();
      const old = f.host.querySelector('iframe')!;
      if (mode === 'timeout') await act(async () => vi.advanceTimersByTimeAsync(60_001));
      else await signal(old, 'openmaic-preview-error');
      if (mode === 'reopen after a revision') {
        await f.click();
        await act(async () =>
          f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
        );
        await f.click();
      } else
        await act(async () =>
          [...f.host.querySelectorAll('button')]
            .find((button) => button.textContent === 'pblV3.application.reopen')!
            .click(),
        );
      expect(mocks.request.mock.calls.map((call) => call[1].action)).toEqual([
        'open',
        'status',
        'open',
      ]);
      const fresh = f.host.querySelector('iframe')!;
      expect(fresh.src).toContain('#second');
      await signal(old, 'openmaic-preview-ready');
      expect(fresh.classList.contains('invisible')).toBe(true);
      await signal(fresh, 'openmaic-preview-ready');
      expect(fresh.classList.contains('invisible')).toBe(false);
      // Bounded startup observation can expose explicit Reopen for a document
      // that already succeeded. Returning to running must retain that document.
      mocks.request.mockResolvedValue({ ...healthyStatus, state: 'starting' });
      await act(async () => f.root.render(createElement(Harness, { blockedBy: 'command' })));
      await act(async () => f.root.render(createElement(Harness)));
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      mocks.request.mockResolvedValueOnce(healthyStatus);
      await act(async () =>
        [...f.host.querySelectorAll('button')]
          .find((button) => button.textContent === 'pblV3.application.reopen')!
          .click(),
      );
      expect(mocks.request.mock.calls.map((call) => call[1].action)).toEqual([
        'open',
        'status',
        'open',
        ...Array(22).fill('status'),
      ]);
      expect(f.host.querySelector('iframe')).toBe(fresh);
    } finally {
      await f.cleanup();
    }
  },
);

it.each(['terminal', 'command', 'assessment'] as const)(
  'retains an initial candidate that becomes ready during %s pause',
  async (pause) => {
    const first = {
      ...running,
      preview: { ...running.preview, url: 'https://isolated.example/__openmaic_preview#first' },
    };
    mocks.request
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(healthyStatus)
      .mockResolvedValue({
        ...first,
        preview: { ...first.preview, url: 'https://isolated.example/__openmaic_preview#duplicate' },
      });
    const f = await fixture();
    try {
      await f.click();
      const frame = f.host.querySelector('iframe')!;
      frame.contentDocument!.write('<!doctype html><body></body>');
      frame.contentDocument!.close();
      const draft = frame.contentDocument!.createElement('input');
      draft.value = 'unsaved draft';
      frame.contentDocument!.body.append(draft);
      await act(async () =>
        f.root.render(
          createElement(Harness, {
            blockedBy: pause,
          }),
        ),
      );
      await act(async () =>
        window.dispatchEvent(
          new MessageEvent('message', {
            source: frame.contentWindow,
            origin: 'https://isolated.example',
            data: { type: 'openmaic-preview-ready' },
          }),
        ),
      );
      expect(frame.hasAttribute('inert')).toBe(true);
      await act(async () => f.root.render(createElement(Harness)));
      expect(mocks.request.mock.calls.map((call) => call[1].action)).toEqual(['open', 'status']);
      expect(f.host.querySelector('iframe')).toBe(frame);
      expect(frame.contentDocument!.querySelector('input')).toBe(draft);
      expect(draft.value).toBe('unsaved draft');
      expect(frame.hasAttribute('inert')).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
);

it('opens the application once on entry, including a read-only Agent opening, and respects collapse', async () => {
  mocks.request.mockResolvedValue(running);
  const f = await fixture();
  try {
    await act(async () =>
      f.root.render(createElement(Harness, { automatic: true, current: { ...view, busy: true } })),
    );
    expect(mocks.request.mock.calls.map((call) => call[1].action)).toEqual(['open']);
    expect(
      f.host.querySelector('[data-testid="pbl-application-open"]')?.getAttribute('aria-expanded'),
    ).toBe('true');
    await f.click();
    await act(async () =>
      f.root.render(createElement(Harness, { automatic: true, current: { ...view, revision: 1 } })),
    );
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(
      f.host.querySelector('[data-testid="pbl-application-open"]')?.getAttribute('aria-expanded'),
    ).toBe('false');
  } finally {
    await f.cleanup();
  }
});

it.each([
  { change: 'epoch', reopened: false },
  { change: 'epoch', reopened: true },
  { change: 'environment', reopened: false },
  { change: 'environment', reopened: true },
])(
  'respects the last preview toggle after a $change change (reopened: $reopened)',
  async ({ change, reopened }) => {
    const current: LearningView = {
      ...view,
      application: { ...view.application!, standaloneFrontend: true },
    };
    mocks.request.mockImplementation((_url, input) =>
      input.action === 'frontend'
        ? {
            ...running,
            preview: {
              ...running.preview,
              url: `https://isolated.example/${input.environmentId}/${input.epoch}`,
            },
          }
        : { observedAt: '', state: 'running' },
    );
    const f = await fixture();
    try {
      await act(async () => f.root.render(createElement(Harness, { current, automatic: true })));
      const originalFrame = f.host.querySelector('iframe')!;
      expect(originalFrame).not.toBeNull();
      await f.click();
      if (reopened) await f.click();
      expect(f.host.querySelector('iframe')).toBe(originalFrame);

      const environmentId = change === 'environment' ? 'replacement' : current.environmentId!;
      const epoch = change === 'epoch' ? 1 : 0;
      await act(async () =>
        f.root.render(
          createElement(Harness, {
            current: { ...current, environmentId },
            workbenchEnvironmentId: environmentId,
            epoch,
            automatic: true,
          }),
        ),
      );
      expect(
        f.host.querySelector('[data-testid="pbl-application-open"]')?.getAttribute('aria-expanded'),
      ).toBe(String(reopened));
      const replacementFrame = f.host.querySelector('iframe');
      if (reopened) {
        expect(replacementFrame).not.toBe(originalFrame);
        expect(replacementFrame?.src).toBe(`https://isolated.example/${environmentId}/${epoch}`);
        expect(mocks.request.mock.calls.map(([, request]) => request.action)).toEqual([
          'open',
          'frontend',
          'open',
          'frontend',
        ]);
      } else {
        expect(replacementFrame).toBeNull();
        expect(mocks.request.mock.calls.map(([, request]) => request.action)).toEqual([
          'open',
          'frontend',
        ]);
      }
    } finally {
      await f.cleanup();
    }
  },
);

it('keeps preview input active through a read-only reply and its background unchanged-source check', async () => {
  let finish!: (value: ApplicationObservation) => void;
  mocks.request.mockResolvedValueOnce(running).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const f = await fixture();
  try {
    await f.click();
    const frame = f.host.querySelector('iframe')!;
    await act(async () =>
      f.root.render(createElement(Harness, { current: { ...view, busy: true, revision: 1 } })),
    );
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(mocks.request.mock.calls[1][1].action).toBe('status');
    await act(async () =>
      f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
    );
    expect(mocks.request.mock.calls[1][1].action).toBe('status');
    expect(frame.hasAttribute('inert')).toBe(false);
    await act(async () => finish(healthyStatus));
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(mocks.request).toHaveBeenCalledTimes(2);
  } finally {
    await f.cleanup();
  }
});

it.each(['operation', 'stopped-run', 'revision'])(
  'checks a process-served document during read-only teaching after a %s change',
  async (change) => {
    const initial = { ...running, runId: 'first' };
    const replacement = {
      ...running,
      runId: 'second',
      preview: { ...running.preview, url: 'https://isolated.example/__openmaic_preview#second' },
    };
    let finish!: (value: ApplicationObservation) => void;
    mocks.request
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce(replacement);
    const f = await fixture();
    try {
      await f.click();
      const frame = f.host.querySelector('iframe')!;
      const current = { ...view, revision: change === 'revision' ? 1 : 0, busy: true };
      if (change === 'operation') {
        await act(async () =>
          f.root.render(createElement(Harness, { current, blockedBy: 'command' })),
        );
        expect(frame.hasAttribute('inert')).toBe(true);
      }
      await act(async () =>
        f.root.render(
          createElement(Harness, {
            current,
            stoppedApplicationRunIds: change === 'stopped-run' ? ['first'] : [],
          }),
        ),
      );
      expect(mocks.request.mock.calls.map(([, request]) => request.action)).toEqual([
        'open',
        'status',
      ]);
      expect(frame.hasAttribute('inert')).toBe(change !== 'revision');
      await act(async () =>
        finish(
          change === 'stopped-run'
            ? { observedAt: '', state: 'stopped' }
            : { ...replacement, preview: undefined, sourceChanged: false },
        ),
      );
      expect(mocks.request.mock.calls.map(([, request]) => request.action)).toEqual([
        'open',
        'status',
        'open',
      ]);
      const candidate = f.host.querySelectorAll('iframe')[1];
      expect(frame.hasAttribute('inert')).toBe(true);
      expect(candidate.hasAttribute('inert')).toBe(true);
      await act(async () => frame.dispatchEvent(new Event('load')));
      expect(frame.hasAttribute('inert')).toBe(true);
      await act(async () =>
        window.dispatchEvent(
          new MessageEvent('message', {
            source: candidate.contentWindow,
            origin: 'https://isolated.example',
            data: { type: 'openmaic-preview-ready' },
          }),
        ),
      );
      expect(f.host.querySelectorAll('iframe')).toHaveLength(1);
      expect(candidate.hasAttribute('inert')).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
);

it.each(['left open', 'reopened before release', 'reopened after release'])(
  'reconciles the saved version independently of teaching after a workspace hold (panel %s)',
  async (panel) => {
    const first = {
      sourceSequence: '1',
      launchPaused: false,
      runId: running.runId,
      runState: 'running' as const,
    };
    const next = { ...first, sourceSequence: '2' };
    const current = { ...view, busy: true };
    const replacement = {
      ...running,
      runId: 'replacement',
      preview: {
        ...running.preview,
        url: 'https://isolated.example/__openmaic_preview#replacement',
      },
    };
    mocks.request
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce({ ...healthyStatus, sourceChanged: true })
      .mockResolvedValueOnce(replacement);
    const actions = () => mocks.request.mock.calls.map(([, req]) => req.action);
    const f = await fixture();
    try {
      await act(async () => f.root.render(createElement(Harness, { current, runtime: first })));
      await f.click();
      const old = f.host.querySelector('iframe')!;
      await act(async () =>
        f.root.render(
          createElement(Harness, {
            current,
            runtime: { ...next, blockedBy: 'command', launchPaused: true },
          }),
        ),
      );
      expect(old.hasAttribute('inert')).toBe(true);
      if (panel !== 'left open') await f.click();
      if (panel === 'reopened before release') await f.click();
      expect(actions()).toEqual(['open']);
      await act(async () => f.root.render(createElement(Harness, { current, runtime: next })));
      if (panel === 'reopened after release') {
        expect(actions()).toEqual(['open']);
        await f.click();
      }
      expect(actions()).toEqual(['open', 'status', 'open']);
      expect(mocks.request.mock.calls.at(-1)![1].sourceSequence).toBe('2');
      const candidate = f.host.querySelectorAll('iframe')[1];
      expect(candidate.hasAttribute('inert')).toBe(true);
      expect(old.hasAttribute('inert')).toBe(true);
      await act(async () =>
        window.dispatchEvent(
          new MessageEvent('message', {
            source: candidate.contentWindow,
            origin: 'https://isolated.example',
            data: { type: 'openmaic-preview-ready' },
          }),
        ),
      );
      expect(f.host.querySelector('iframe')).toBe(candidate);
      expect(candidate.hasAttribute('inert')).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
);

it.each([false, true])(
  'renews a grant that expired during a real hold only on explicit open (%s)',
  async (reopened) => {
    vi.useFakeTimers();
    const ticket = { ...running, preview: { ...running.preview, expiresAt: Date.now() + 1000 } };
    mocks.request
      .mockResolvedValueOnce(ticket)
      .mockResolvedValueOnce(healthyStatus)
      .mockResolvedValue(running);
    const f = await fixture();
    try {
      await f.click();
      await act(async () => f.root.render(createElement(Harness, { blockedBy: 'terminal' })));
      if (reopened) await f.click();
      await act(async () => vi.advanceTimersByTimeAsync(1001));
      if (reopened) await f.click();
      expect(mocks.request).toHaveBeenCalledTimes(1);
      await act(async () => f.root.render(createElement(Harness)));
      expect(mocks.request.mock.calls.map(([, req]) => req.action)).toEqual(
        reopened ? ['open', 'status', 'open'] : ['open'],
      );
    } finally {
      await f.cleanup();
    }
  },
);

it('does not automatically replay a failed default launch', async () => {
  mocks.request.mockRejectedValue(new Error('Unknown remote outcome'));
  const f = await fixture();
  try {
    await act(async () => f.root.render(createElement(Harness, { automatic: true })));
    expect(mocks.request).toHaveBeenCalledTimes(1);
    await act(async () =>
      f.root.render(createElement(Harness, { automatic: true, current: { ...view, revision: 1 } })),
    );
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(f.host.textContent).toContain('Unknown remote outcome');
  } finally {
    await f.cleanup();
  }
});

it('opens the preview independently when opening teaching has not started or fails', async () => {
  mocks.request.mockResolvedValue(running);
  const f = await fixture();
  try {
    await act(async () =>
      f.root.render(
        createElement(Harness, {
          automatic: true,
          current: { ...view, needsOpening: true },
        }),
      ),
    );
    expect(mocks.request).toHaveBeenCalledTimes(1);
    const firstFrame = f.host.querySelector('iframe');
    expect(firstFrame).not.toBeNull();
    await act(async () =>
      f.root.render(
        createElement(Harness, {
          automatic: true,
          current: { ...view, revision: 1, needsOpening: true, busy: true },
        }),
      ),
    );
    expect(mocks.request.mock.calls.map(([, request]) => request.action)).toEqual([
      'open',
      'status',
    ]);
    expect(mocks.request.mock.calls[0][1].revision).toBe(0);
    expect(f.host.querySelector('iframe')).toBe(firstFrame);
  } finally {
    await f.cleanup();
  }
});

it.each(['before', 'after'])(
  'retries a definitely rejected automatic launch only with a newer revision arriving %s refusal',
  async (order) => {
    let reject!: (error: Error) => void;
    mocks.request
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, fail) => {
            reject = fail;
          }),
      )
      .mockResolvedValue(running);
    const f = await fixture();
    const advance = () =>
      f.root.render(createElement(Harness, { automatic: true, current: { ...view, revision: 1 } }));
    try {
      await act(async () => f.root.render(createElement(Harness, { automatic: true })));
      const first = mocks.request.mock.calls[0][1];
      if (order === 'before') await act(async () => advance());
      await act(async () =>
        reject(
          new SandboxRequestError('Progress changed', 409, 'SANDBOX_CONFLICT', 'PROGRESS_CHANGED'),
        ),
      );
      if (order === 'after') {
        expect(mocks.request).toHaveBeenCalledTimes(1);
        await act(async () => f.root.render(createElement(Harness, { automatic: true })));
        expect(mocks.request).toHaveBeenCalledTimes(1);
        await act(async () => advance());
      }
      expect(mocks.request).toHaveBeenCalledTimes(2);
      expect(mocks.request.mock.calls[1][1].revision).toBe(1);
      expect(mocks.request.mock.calls[1][1].id).not.toBe(first.id);
      expect(f.host.querySelector('iframe')).not.toBeNull();
    } finally {
      await f.cleanup();
    }
  },
);

it.each([false, true])(
  'preserves an independently served page across backend runs only with its reconnect contract (%s)',
  async (canReconnect) => {
    const current: LearningView = {
      ...view,
      application: { ...view.application!, standaloneFrontend: true },
    };
    let grants = 0;
    let runId = 'original';
    mocks.request.mockImplementation((_url, { action }) =>
      action === 'frontend'
        ? {
            ...running,
            preview: {
              ...running.preview,
              url: 'https://isolated.example/__openmaic_preview#g' + ++grants,
            },
          }
        : { ...healthyStatus, runId },
    );
    const f = await fixture();
    const render = () =>
      f.root.render(
        createElement(Harness, {
          current,
          automatic: true,
          runtime: { runId, runState: 'running', sourceSequence: '10', launchPaused: false },
        }),
      );
    const ready = (frame: HTMLIFrameElement, capability: boolean) =>
      act(async () =>
        window.dispatchEvent(
          new MessageEvent('message', {
            source: frame.contentWindow,
            origin: 'https://isolated.example',
            data: { type: 'openmaic-preview-ready', canReconnect: capability },
          }),
        ),
      );
    try {
      await act(async () => render());
      const first = f.host.querySelector('iframe')!;
      await ready(first, canReconnect);
      expect(first.hasAttribute('inert')).toBe(false);
      runId = 'replacement';
      await act(async () => render());
      if (canReconnect) {
        expect(f.host.querySelectorAll('iframe')).toHaveLength(1);
        expect(f.host.querySelector('iframe')).toBe(first);
        expect(first.hasAttribute('inert')).toBe(false);
        expect(grants).toBe(1);
      } else {
        const candidate = f.host.querySelectorAll('iframe')[1];
        expect(candidate).toBeDefined();
        expect(first.hasAttribute('inert')).toBe(true);
        expect(candidate.hasAttribute('inert')).toBe(true);
        await ready(first, true);
        expect(candidate.hasAttribute('inert')).toBe(true);
        await ready(candidate, false);
        expect(f.host.querySelector('iframe')).toBe(candidate);
        expect(candidate.hasAttribute('inert')).toBe(false);
        expect(grants).toBe(2);
      }
    } finally {
      await f.cleanup();
    }
  },
);

it('reports a failed process without an automatic crash loop and opens again after a saved change', async () => {
  const f = await fixture();
  const base = { sourceSequence: '1', runId: 'current-run', launchPaused: false };
  mocks.request
    .mockResolvedValueOnce(running)
    .mockResolvedValueOnce({ ...healthyStatus, state: 'failed', output: 'Build failed' })
    .mockResolvedValueOnce({ ...healthyStatus, state: 'failed' })
    .mockResolvedValueOnce({ ...running, runId: 'fixed' });
  const actions = () => mocks.request.mock.calls.map(([, req]) => req.action);
  try {
    await act(async () =>
      f.root.render(
        createElement(Harness, { automatic: true, runtime: { ...base, runState: 'running' } }),
      ),
    );
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    const failed = { ...base, runState: 'failed' as const };
    await act(async () =>
      f.root.render(createElement(Harness, { automatic: true, runtime: failed })),
    );
    expect(frame.hasAttribute('inert')).toBe(true);
    expect(f.host.textContent).toContain('Build failed');
    await act(async () =>
      f.root.render(
        createElement(Harness, {
          current: { ...view, busy: true, revision: 2 },
          automatic: true,
          runtime: { ...failed },
        }),
      ),
    );
    expect(actions()).toEqual(['open', 'status']);
    await act(async () =>
      f.root.render(
        createElement(Harness, { automatic: true, runtime: { ...failed, sourceSequence: '2' } }),
      ),
    );
    expect(actions()).toEqual(['open', 'status', 'status', 'open']);
  } finally {
    await f.cleanup();
  }
});

it('does not abort a delayed launch when only the teaching revision advances', async () => {
  const f = await fixture();
  let finish!: (result: ApplicationObservation) => void;
  let launchSignal!: AbortSignal;
  const runtime = { sourceSequence: '12', launchPaused: false };
  mocks.request.mockImplementationOnce((_url, _body, signal) => {
    launchSignal = signal;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  try {
    await act(async () => f.root.render(createElement(Harness, { automatic: true, runtime })));
    await act(async () =>
      f.root.render(
        createElement(Harness, {
          automatic: true,
          runtime,
          current: { ...view, busy: true, revision: 8 },
        }),
      ),
    );
    expect(launchSignal.aborted).toBe(false);
    await act(async () => finish(running));
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.request.mock.calls[0][1].sourceSequence).toBe('12');
  } finally {
    await f.cleanup();
  }
});

it('drops a late launch for a superseded saved version before displaying its page', async () => {
  let first!: (r: ApplicationObservation) => void;
  let second!: (r: ApplicationObservation) => void;
  const f = await fixture();
  const render = (sourceSequence: string) =>
    f.root.render(
      createElement(Harness, { automatic: true, runtime: { sourceSequence, launchPaused: false } }),
    );
  mocks.request
    .mockImplementationOnce(
      () =>
        new Promise((r) => {
          first = r;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((r) => {
          second = r;
        }),
    );
  try {
    await act(async () => render('1'));
    await act(async () => render('2'));
    expect(mocks.request.mock.calls.map((request) => request[1].sourceSequence)).toEqual([
      '1',
      '2',
    ]);
    await act(async () => first(running));
    expect(f.host.querySelector('iframe')).toBeNull();
    await act(async () => second({ ...running, runId: 'second' }));
    expect(f.host.querySelector('iframe')).not.toBeNull();
  } finally {
    await f.cleanup();
  }
});

it('an uncertain provider observation causes a read-only check; confirmed recovery keeps the same document', async () => {
  const f = await fixture();
  const render = (runState: 'running' | 'unknown') =>
    f.root.render(
      createElement(Harness, {
        automatic: true,
        runtime: {
          sourceSequence: '10',
          launchPaused: false,
          runId: running.runId,
          runState,
        },
      }),
    );
  mocks.request
    .mockResolvedValueOnce(running)
    .mockResolvedValueOnce({ state: 'unknown', observedAt: '' })
    .mockResolvedValueOnce(healthyStatus);
  try {
    await act(async () => render('running'));
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    await act(async () => render('unknown'));
    expect(frame.hasAttribute('inert')).toBe(true);
    expect(f.host.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => render('running'));
    expect(mocks.request.mock.calls.map(([, req]) => req.action)).toEqual([
      'open',
      'status',
      'status',
    ]);
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hasAttribute('inert')).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it('keeps the loaded document when open confirms the saved sources have reverted to that run', async () => {
  const f = await fixture();
  const render = (sourceSequence: string) =>
    f.root.render(
      createElement(Harness, { automatic: true, runtime: { sourceSequence, launchPaused: false } }),
    );
  mocks.request
    .mockResolvedValueOnce(running)
    .mockResolvedValueOnce({ ...healthyStatus, sourceChanged: true })
    .mockResolvedValueOnce({
      ...running,
      preview: { ...running.preview, url: 'https://isolated.example/preview#new-ticket' },
    });
  try {
    await act(async () => render('1'));
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    await act(async () => render('2'));
    expect(mocks.request.mock.calls.map(([, req]) => req.action)).toEqual([
      'open',
      'status',
      'open',
    ]);
    expect(f.host.querySelectorAll('iframe')).toHaveLength(1);
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hasAttribute('inert')).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it('a genuinely newer saved version recovers a lost first launch without replaying its receipt', async () => {
  const f = await fixture();
  mocks.request.mockRejectedValueOnce(new Error('Disconnected')).mockResolvedValueOnce(running);
  const render = (sourceSequence: string, revision: number) =>
    f.root.render(
      createElement(Harness, {
        automatic: true,
        runtime: { sourceSequence, launchPaused: false },
        current: { ...view, revision },
      }),
    );
  try {
    await act(async () => render('1', 1));
    await act(async () => render('1', 2));
    expect(mocks.request).toHaveBeenCalledTimes(1);
    await act(async () => render('2', 2));
    expect(mocks.request.mock.calls.map((c) => c[1].action)).toEqual(['open', 'open']);
    expect(mocks.request.mock.calls[0][1].id).not.toBe(mocks.request.mock.calls[1][1].id);
    expect(f.host.querySelector('iframe')).not.toBeNull();
  } finally {
    await f.cleanup();
  }
});

it.each(['before open', 'during open'] as const)(
  'checks the initial grant against a replacement reported %s before mounting any document',
  async (order) => {
    const f = await fixture();
    let grant!: (result: ApplicationObservation) => void;
    let probe!: (result: ApplicationObservation) => void;
    const render = (runId: string) =>
      f.root.render(
        createElement(Harness, {
          automatic: true,
          runtime: {
            runId,
            runState: 'running',
            sourceSequence: '11',
            launchPaused: false,
          },
        }),
      );
    const fresh = {
      ...running,
      runId: 'second',
      preview: { ...running.preview, url: running.preview.url + '#second' },
    };
    mocks.request
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            grant = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            probe = resolve;
          }),
      )
      .mockResolvedValue(fresh);
    try {
      await act(async () => render(order === 'before open' ? 'second' : 'first'));
      if (order === 'during open') await act(async () => render('second'));
      await act(async () => grant({ ...running, runId: 'first' }));
      expect(f.host.querySelector('iframe')).toBeNull();
      expect(mocks.request.mock.calls.map(([, req]) => req.action)).toEqual(['open', 'status']);
      await act(async () => probe({ ...healthyStatus, runId: 'second' }));
      const frame = f.host.querySelector('iframe')!;
      expect(frame.src).toBe(fresh.preview.url);
      expect(frame.hasAttribute('inert')).toBe(true);
      await act(async () => frame.dispatchEvent(new Event('load')));
      expect(frame.hasAttribute('inert')).toBe(false);
      expect(mocks.request.mock.calls.map(([, req]) => req.action)).toEqual([
        'open',
        'status',
        'open',
      ]);
      expect(mocks.request.mock.calls[2][1].id).not.toBe(mocks.request.mock.calls[0][1].id);
    } finally {
      await f.cleanup();
    }
  },
);

it('accepts the confirmed new launch when its workbench snapshot still describes the previous process', async () => {
  const f = await fixture();
  mocks.request.mockResolvedValueOnce(running).mockResolvedValueOnce(healthyStatus);
  try {
    await act(async () =>
      f.root.render(
        createElement(Harness, {
          automatic: true,
          runtime: {
            sourceSequence: '1',
            runId: 'previous',
            runState: 'running',
            launchPaused: false,
          },
        }),
      ),
    );
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(mocks.request.mock.calls.map(([, req]) => req.action)).toEqual(['open', 'status']);
  } finally {
    await f.cleanup();
  }
});

it('binds a legacy process-served grant to the observed run before mounting it and retains the form on a teaching revision', async () => {
  const f = await fixture();
  let check!: (result: ApplicationObservation) => void;
  const grant = {
    state: 'running',
    observedAt: '',
    sourceChanged: false,
    preview: running.preview,
  } satisfies ApplicationObservation;
  mocks.request
    .mockResolvedValueOnce(grant)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          check = resolve;
        }),
    )
    .mockResolvedValue(healthyStatus);
  try {
    await f.click();
    expect(f.host.querySelector('iframe')).toBeNull();
    await act(async () => check(healthyStatus));
    const frame = f.host.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    await act(async () =>
      f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
    );
    expect(f.host.querySelectorAll('iframe')).toHaveLength(1);
    expect(f.host.querySelector('iframe')).toBe(frame);
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(mocks.request.mock.calls.map(([, req]) => req.action)).toEqual([
      'open',
      'status',
      'status',
    ]);
  } finally {
    await f.cleanup();
  }
});

it.each(['collapsed', 'another replacement', 'stale second grant'] as const)(
  'honors new evidence during the initial grant check (%s)',
  async (outcome) => {
    const f = await fixture();
    const render = (runId: string) =>
      f.root.render(
        createElement(Harness, {
          automatic: true,
          runtime: {
            runId,
            runState: 'running',
            sourceSequence: '1',
            launchPaused: false,
          },
        }),
      );
    let check!: (observation: ApplicationObservation) => void;
    mocks.request
      .mockResolvedValueOnce({ ...running, runId: 'first' })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            check = resolve;
          }),
      )
      .mockResolvedValue({
        ...running,
        runId: outcome === 'stale second grant' ? 'first' : 'third',
      });
    try {
      await act(async () => render('second'));
      if (outcome === 'collapsed') await f.click();
      if (outcome === 'another replacement') await act(async () => render('third'));
      await act(async () => check({ ...healthyStatus, runId: 'second' }));
      const frame = f.host.querySelector('iframe');
      if (outcome === 'another replacement') {
        expect(frame).not.toBeNull();
        await act(async () => frame!.dispatchEvent(new Event('load')));
        expect(frame!.hasAttribute('inert')).toBe(false);
      } else {
        expect(frame).toBeNull();
        if (outcome === 'stale second grant')
          expect(f.host.querySelector('[role="alert"]')).not.toBeNull();
      }
      expect(mocks.request.mock.calls.map(([, req]) => req.action)).toEqual(
        outcome === 'collapsed' ? ['open', 'status'] : ['open', 'status', 'open'],
      );
    } finally {
      await f.cleanup();
    }
  },
);

it('replaces a legacy document after status identifies a different process with the same sources', async () => {
  const f = await fixture();
  const oldGrant = {
    observedAt: '',
    state: 'running',
    sourceChanged: false,
    preview: running.preview,
  };
  const replaced = { ...healthyStatus, runId: 'second' };
  mocks.request
    .mockResolvedValueOnce(oldGrant)
    .mockResolvedValueOnce(healthyStatus)
    .mockResolvedValueOnce(replaced)
    .mockResolvedValueOnce({
      ...oldGrant,
      preview: { ...running.preview, url: running.preview.url + '#second' },
    })
    .mockResolvedValueOnce(replaced);
  try {
    await f.click();
    const first = f.host.querySelector('iframe')!;
    expect(first.hasAttribute('inert')).toBe(false);
    await act(async () =>
      f.root.render(createElement(Harness, { current: { ...view, revision: 1 } })),
    );
    const next = f.host.querySelectorAll('iframe')[1];
    expect(first.hasAttribute('inert')).toBe(true);
    expect(next.hasAttribute('inert')).toBe(true);
    await act(async () => next.dispatchEvent(new Event('load')));
    expect(next.hasAttribute('inert')).toBe(false);
    expect(f.host.contains(first)).toBe(false);
    expect(mocks.request.mock.calls.map(([, req]) => req.action)).toEqual([
      'open',
      'status',
      'status',
      'open',
      'status',
    ]);
  } finally {
    await f.cleanup();
  }
});

it('recovers changed sources detected while identifying the first legacy grant without another teaching revision', async () => {
  const f = await fixture();
  const oldGrant = {
    state: 'running',
    observedAt: '',
    sourceChanged: false,
    preview: running.preview,
  };
  const changed = { ...healthyStatus, sourceChanged: true };
  let restart!: (observation: ApplicationObservation) => void;
  mocks.request
    .mockResolvedValueOnce(oldGrant)
    .mockResolvedValueOnce(changed)
    .mockResolvedValueOnce(changed)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          restart = resolve;
        }),
    )
    .mockResolvedValueOnce({ ...healthyStatus, runId: 'second' });
  try {
    await f.click();
    expect(f.host.querySelector('iframe')).toBeNull();
    expect(mocks.request.mock.calls.map(([, req]) => req.action)).toEqual([
      'open',
      'status',
      'status',
      'restart',
    ]);
    const replacement = {
      ...oldGrant,
      state: 'running' as const,
      preview: { ...running.preview, url: running.preview.url + '#fresh' },
    };
    await act(async () => restart(replacement));
    const frame = f.host.querySelector('iframe')!;
    expect(frame.src).toBe(replacement.preview.url);
    await act(async () => frame.dispatchEvent(new Event('load')));
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(mocks.request).toHaveBeenCalledTimes(5);
  } finally {
    await f.cleanup();
  }
});

it('discards the pending initial grant on a terminal status and lets the student reopen', async () => {
  const f = await fixture();
  let check!: (observation: ApplicationObservation) => void;
  mocks.request
    .mockResolvedValueOnce({ ...running, runId: 'obsolete' })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          check = resolve;
        }),
    )
    .mockResolvedValue(running);
  try {
    await act(async () =>
      f.root.render(
        createElement(Harness, {
          automatic: true,
          runtime: {
            runId: running.runId,
            runState: 'running',
            sourceSequence: '1',
            launchPaused: false,
          },
        }),
      ),
    );
    await act(async () => check({ observedAt: '', state: 'failed' }));
    expect(f.host.querySelector('iframe')).toBeNull();
    expect(mocks.request).toHaveBeenCalledTimes(2);
    const reopen = [...f.host.querySelectorAll('button')].find(
      (button) => button.textContent === 'pblV3.application.reopen',
    )!;
    expect(reopen.disabled).toBe(false);
    await act(async () => reopen.click());
    expect(f.host.querySelector('iframe')).not.toBeNull();
  } finally {
    await f.cleanup();
  }
});

it('recovers a failed service when its standalone document also missed readiness', async () => {
  vi.useFakeTimers();
  const current: LearningView = {
    ...view,
    application: { ...view.application!, standaloneFrontend: true },
  };
  let failed = false;
  let runId = 'original';
  let grants = 0;
  mocks.request.mockImplementation((_url, { action }) => {
    if (action === 'frontend')
      return {
        ...running,
        preview: {
          url: `https://isolated.example/page#${++grants}`,
          expiresAt: Date.now() + 300_000,
        },
      };
    if (action === 'open' && failed) {
      runId = 'recovered';
      failed = false;
    }
    return failed ? { state: 'failed', observedAt: '' } : { ...healthyStatus, runId };
  });
  const f = await fixture();
  const render = () =>
    act(async () =>
      f.root.render(
        createElement(Harness, {
          current,
          automatic: true,
          runtime: {
            runId,
            runState: failed ? 'failed' : 'running',
            sourceSequence: '1',
            launchPaused: false,
          },
        }),
      ),
    );
  try {
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(grants).toBe(2);
    expect(f.host.querySelector('[role="alert"]')?.textContent).toContain(
      'pblV3.application.unavailable',
    );
    failed = true;
    await render();
    expect(mocks.request.mock.lastCall?.[1].action).toBe('status');
    const reopen = [...f.host.querySelectorAll('button')].find(
      (button) => button.textContent === 'pblV3.application.reopen',
    )!;
    expect(reopen.disabled).toBe(false);
    const before = mocks.request.mock.calls.length;
    await act(async () => reopen.click());
    expect(mocks.request.mock.calls.slice(before).map(([, request]) => request.action)).toContain(
      'open',
    );
    const frame = f.host.querySelector('iframe')!;
    expect(frame.src).toContain('#3');
    expect(frame.hasAttribute('inert')).toBe(true);
    await act(async () => frame.dispatchEvent(new Event('load')));
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(f.host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await f.cleanup();
  }
});

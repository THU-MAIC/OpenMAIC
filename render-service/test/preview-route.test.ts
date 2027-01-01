import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Browser } from 'puppeteer-core';
import { PreviewGate } from '../src/preview-gate.js';
import {
  ChromiumPreviewRenderer,
  PreviewTimeoutError,
  type PreviewRenderer,
} from '../src/preview-renderer.js';
import {
  MAX_INTERACTIVE_HTML_DEPTH,
  MAX_INTERACTIVE_HTML_ELEMENTS,
} from '../src/preview-validation.js';
import type { RenderExecutor } from '../src/render-executor.js';
import { Semaphore } from '../src/semaphore.js';
import { waitUntil } from './support/async.js';
import {
  createMemoryArtifactStore,
  createMemoryJobStore,
  succeedingExecutor,
} from './support/fakes.js';
import { submitRender } from './support/identities.js';

process.env.RENDER_SERVICE_NO_LISTEN = 'true';

type AppDeps = import('../src/main.js').AppDeps;
let createApp: typeof import('../src/main.js').createApp;
let RenderCoordinator: typeof import('../src/render-coordinator.js').RenderCoordinator;

beforeAll(async () => {
  ({ createApp } = await import('../src/main.js'));
  ({ RenderCoordinator } = await import('../src/render-coordinator.js'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function previewPayload() {
  return {
    version: 1,
    scene: {
      id: 'scene-1',
      stageId: 'stage-1',
      order: 1,
      title: 'Preview me',
      type: 'slide',
      content: {
        type: 'slide',
        canvas: {
          id: 'canvas-1',
          viewportSize: 1000,
          viewportRatio: 0.5625,
          theme: {
            backgroundColor: '#fff',
            themeColors: ['#000'],
            fontColor: '#111',
            fontName: 'Inter',
          },
          elements: [{ id: 'text-1', type: 'text', content: 'Preview' }],
        },
      },
      actions: [],
    },
    stage: { id: 'stage-1', name: 'Preview course' },
    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
  } as const;
}

function previewRequest(
  payload: unknown = previewPayload(),
  identity = 'preview-user',
  path = '/preview',
): Request {
  return new Request(new URL(path, 'https://example.com'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-openmaic-client': identity },
    body: JSON.stringify(payload),
  });
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for condition');
}

function appWith(
  previewRenderer: PreviewRenderer,
  previewGate = new PreviewGate(8, 2),
  options: {
    extractionGate?: Semaphore;
    previewExecutionGate?: Semaphore;
    previewDeadlineMs?: number;
    previewWaitMs?: number;
    previewMaxJsonBytes?: number;
    resourceMode?: boolean;
    interactiveRuntimeCheck?: AppDeps['interactiveRuntimeCheck'];
    interactiveRuntimeWaitMs?: number;
    onEvent?: AppDeps['onEvent'];
  } = {},
) {
  const jobs = createMemoryJobStore();
  const artifacts = createMemoryArtifactStore().store;
  const coordinator = new RenderCoordinator(succeedingExecutor, jobs, artifacts);
  return createApp({
    jobs,
    artifacts,
    coordinator,
    extractionGate: options.extractionGate ?? new Semaphore(1),
    previewExecutionGate: options.previewExecutionGate,
    previewGate,
    previewRenderer,
    interactiveRuntimeCheck: options.interactiveRuntimeCheck,
    interactiveRuntimeWaitMs: options.interactiveRuntimeWaitMs,
    previewDeadlineMs: options.previewDeadlineMs,
    previewWaitMs: options.previewWaitMs,
    previewMaxJsonBytes: options.previewMaxJsonBytes,
    resourceMode: options.resourceMode,
    onEvent: options.onEvent,
  });
}

describe('POST /interactive-runtime-check', () => {
  const path = '/interactive-runtime-check';

  function runtimeRequest(html = '<!doctype html><p>Widget</p>', endpoint = path) {
    const base = previewPayload();
    return previewRequest(
      {
        ...base,
        scene: {
          ...base.scene,
          type: 'interactive',
          content: { type: 'interactive', html },
          actions: [{ id: 'reveal', type: 'widget_reveal', target: '#part' }],
        },
      },
      'check-user',
      endpoint,
    );
  }

  it('accepts raw hosted library references in both routes and rejects other libraries', async () => {
    const html = '<script src="/vendor/interactive/chart.js@4.4.8/dist/chart.umd.js"></script>';
    const interactiveRuntimeCheck = vi.fn<NonNullable<AppDeps['interactiveRuntimeCheck']>>(
      async () => [],
    );
    const render = vi.fn<PreviewRenderer['render']>(async () => new Uint8Array([137, 80, 78, 71]));
    const app = appWith({ render }, undefined, { interactiveRuntimeCheck });

    expect((await app.fetch(runtimeRequest(html))).status).toBe(200);
    expect(interactiveRuntimeCheck.mock.calls[0]?.[0].scene.content.html).toBe(html);
    const preview = await app.fetch(runtimeRequest(html, '/preview'));
    expect(preview.status).toBe(200);
    expect(preview.headers.get('content-type')).toBe('image/png');
    expect(render.mock.calls[0]?.[0].scene.content).toEqual({ type: 'interactive', html });

    const external = '<script src="https://unrelated.example.test/lib.js"></script>';
    const unlisted = '<script src="/vendor/interactive/unlisted@1.0.0/lib.js"></script>';
    for (const rejected of [external, unlisted]) {
      expect((await app.fetch(runtimeRequest(rejected))).status).toBe(422);
      expect((await app.fetch(runtimeRequest(rejected, '/preview'))).status).toBe(422);
    }
    expect(interactiveRuntimeCheck).toHaveBeenCalledOnce();
    expect(render).toHaveBeenCalledOnce();
  });

  it('rewrites compatible CDN references before validating runtime checks', async () => {
    const html = '<script src="//unpkg.com/katex@0.16.9/dist/katex.min.js"></script>';
    const interactiveRuntimeCheck = vi.fn<NonNullable<AppDeps['interactiveRuntimeCheck']>>(
      async () => [],
    );
    const app = appWith({ render: vi.fn() }, undefined, { interactiveRuntimeCheck });

    expect((await app.fetch(runtimeRequest(html))).status).toBe(200);
    expect(interactiveRuntimeCheck.mock.calls[0]?.[0].scene.content.html).toBe(
      '<script src="/vendor/interactive/katex@0.16.38/dist/katex.min.js"></script>',
    );
  });

  it('returns JSON and shares the PNG preview execution gate', async () => {
    const pending =
      deferred<Awaited<ReturnType<NonNullable<AppDeps['interactiveRuntimeCheck']>>>>();
    const interactiveRuntimeCheck = vi.fn<NonNullable<AppDeps['interactiveRuntimeCheck']>>(
      () => pending.promise,
    );
    const render = vi.fn<PreviewRenderer['render']>();
    const onEvent = vi.fn();
    const app = appWith({ render }, undefined, {
      interactiveRuntimeCheck,
      previewExecutionGate: new Semaphore(1),
      previewWaitMs: 0,
      onEvent,
    });
    const check = app.fetch(runtimeRequest());
    try {
      await waitFor(() => interactiveRuntimeCheck.mock.calls.length === 1);
      const preview = await app.fetch(previewRequest());
      expect(preview.status).toBe(429);
      expect(render).not.toHaveBeenCalled();
    } finally {
      pending.resolve([
        { phase: 'action', actionIndex: 0, actionType: 'REVEAL_ELEMENT', message: 'Missing part' },
      ]);
    }
    const response = await check;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ errors: await pending.promise });
    const request = interactiveRuntimeCheck.mock.calls[0]?.[0];
    expect(request?.scene.actions).toHaveLength(1);
    expect(request?.deadlineMs).toBeLessThanOrEqual(5_000);
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'preview_request',
        route: path,
        runtimeCheckResult: 'checked',
      }),
    );
  });

  function setupWaitingCheck(previewDeadlineMs = 5_000) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const previewExecutionGate = new Semaphore(1);
    const release = previewExecutionGate.tryAcquire()!;
    const waitForExecution = vi.spyOn(previewExecutionGate, 'run');
    const interactiveRuntimeCheck = vi.fn<NonNullable<AppDeps['interactiveRuntimeCheck']>>(
      async () => [],
    );
    const onEvent = vi.fn();
    const app = appWith({ render: vi.fn() }, undefined, {
      previewExecutionGate,
      interactiveRuntimeCheck,
      interactiveRuntimeWaitMs: 2_000,
      previewDeadlineMs,
      onEvent,
    });
    const abort = new AbortController();
    const check = app.fetch(new Request(runtimeRequest(), { signal: abort.signal }));
    return {
      check,
      release,
      abort,
      previewExecutionGate,
      waitForExecution,
      interactiveRuntimeCheck,
      onEvent,
    };
  }

  it('waits for a slot and runs with the remaining deadline', async () => {
    const { check, release, waitForExecution, interactiveRuntimeCheck } = setupWaitingCheck();
    await vi.advanceTimersByTimeAsync(0);
    expect(waitForExecution).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(interactiveRuntimeCheck).not.toHaveBeenCalled();

    release();
    const response = await check;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ errors: [] });
    expect(interactiveRuntimeCheck).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ deadlineMs: 3_500 }),
    );
  });

  it.each([
    { result: 'busy_timeout', deadline: 5_000, elapsed: 2_000, status: 429 },
    { result: 'deadline', deadline: 1_000, elapsed: 1_000, status: 504 },
    { result: 'aborted', deadline: 5_000, elapsed: 500, status: 500 },
  ])('removes the waiter on $result without releasing the held slot', async (test) => {
    const {
      check,
      release,
      abort,
      previewExecutionGate,
      waitForExecution,
      interactiveRuntimeCheck,
      onEvent,
    } = setupWaitingCheck(test.deadline);
    await vi.advanceTimersByTimeAsync(0);
    expect(waitForExecution).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(test.elapsed);
    if (test.result === 'aborted') abort.abort();

    const response = await check;
    expect(response.status).toBe(test.status);
    if (test.result === 'busy_timeout') {
      await expect(response.json()).resolves.toMatchObject({ reason: 'capacity_busy' });
    }
    expect(previewExecutionGate.tryAcquire()).toBeUndefined();
    release();
    const nextRelease = previewExecutionGate.tryAcquire();
    expect(nextRelease).toBeTypeOf('function');
    expect(previewExecutionGate.tryAcquire()).toBeUndefined();
    nextRelease?.();
    expect(interactiveRuntimeCheck).not.toHaveBeenCalled();
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'preview_request',
        route: path,
        runtimeCheckResult: test.result,
      }),
    );
  });

  it('rejects non-interactive scenes and maps an expired check to HTTP 504', async () => {
    const interactiveRuntimeCheck: NonNullable<AppDeps['interactiveRuntimeCheck']> = ({ signal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    const app = appWith({ render: vi.fn() }, undefined, {
      interactiveRuntimeCheck,
      previewDeadlineMs: 100,
    });
    expect((await app.fetch(previewRequest(previewPayload(), 'check-user', path))).status).toBe(
      400,
    );
    expect((await app.fetch(runtimeRequest())).status).toBe(504);
  });
});

describe('POST /preview', () => {
  it.each(['disconnect', 'deadline'])(
    'holds execution capacity through a %s during Chromium launch and its cleanup',
    async (reason) => {
      vi.stubEnv('PRODUCER_HEADLESS_SHELL_PATH', '/test/chromium');
      const launching = deferred<Browser>();
      const closing = deferred();
      const kill = vi.fn();
      const close = vi.fn(() => closing.promise);
      const browser = { close, process: () => ({ kill }) } as unknown as Browser;
      const launch = vi
        .fn<() => Promise<Browser>>()
        .mockImplementationOnce(() => launching.promise)
        .mockRejectedValue(new Error('unexpected parallel Chromium launch'));
      const renderer = new ChromiumPreviewRenderer({ browserLauncher: { launch } });
      const app = appWith(renderer, new PreviewGate(8, 0), {
        previewDeadlineMs: 60_000,
        previewWaitMs: 0,
      });
      const abort = new AbortController();
      const first = app.fetch(new Request(previewRequest(), { signal: abort.signal }));

      try {
        await waitFor(() => launch.mock.calls.length === 1);
        abort.abort(
          reason === 'deadline'
            ? new PreviewTimeoutError('Preview exceeded the deadline')
            : new Error('client disconnected'),
        );
        // Let the abort unwind before submitting the burst. No browser has returned yet.
        await new Promise((resolve) => setTimeout(resolve, 0));
        for (let i = 0; i < 3; i += 1) {
          const rejected = await app.fetch(previewRequest(previewPayload(), `burst-${i}`));
          expect(rejected.status).toBe(429);
          await expect(rejected.json()).resolves.toMatchObject({ reason: 'capacity_busy' });
        }
        expect(launch).toHaveBeenCalledOnce();

        launching.resolve(browser);
        await waitFor(() => close.mock.calls.length === 1);
        const duringCleanup = await app.fetch(previewRequest());
        expect(duringCleanup.status).toBe(429);
        await expect(duringCleanup.json()).resolves.toMatchObject({ reason: 'capacity_busy' });
        expect(kill).toHaveBeenCalledWith('SIGKILL');
      } finally {
        launching.resolve(browser);
        closing.resolve();
        await first;
      }
      expect((await first).status).toBe(reason === 'deadline' ? 504 : 500);

      // A later launch failure proves the slot became available after cleanup.
      launch.mockRejectedValueOnce(new Error('next launch reached'));
      const next = await app.fetch(previewRequest());
      expect(next.status).toBe(500);
      await expect(next.json()).resolves.toEqual({ error: 'next launch reached' });
    },
  );

  it('rejects resource mode before parsing the request or starting Chromium', async () => {
    const render = vi.fn<PreviewRenderer['render']>();
    const response = await appWith({ render }, undefined, {
      resourceMode: true,
      // A normal route would reject this body as oversized first. Resource mode
      // must win before even declared-length/body processing.
      previewMaxJsonBytes: 1,
    }).fetch(previewRequest());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'Preview is unavailable while per-task resource budgets are enabled',
      reason: 'resource_mode_unsupported',
    });
    expect(render).not.toHaveBeenCalled();
  });

  it('returns the rendered PNG synchronously', async () => {
    const render = vi.fn<PreviewRenderer['render']>(async () => new Uint8Array([137, 80, 78, 71]));
    const response = await appWith({ render }).fetch(previewRequest());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('content-length')).toBe('4');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
    expect(render).toHaveBeenCalledWith(
      expect.objectContaining({
        scene: previewPayload().scene,
        stage: previewPayload().stage,
        viewport: previewPayload().viewport,
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it.each([
    {
      name: 'non-JSON content',
      request: new Request('http://test/preview', { method: 'POST', body: 'not json' }),
      error: 'Expected application/json',
    },
    {
      name: 'malformed JSON',
      request: new Request('http://test/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      }),
      error: 'Expected valid JSON',
    },
    {
      name: 'invalid scene',
      request: previewRequest({ ...previewPayload(), scene: { id: 'incomplete' } }),
      error: 'Invalid scene',
    },
    {
      name: 'mismatched stage',
      request: previewRequest({
        ...previewPayload(),
        stage: { id: 'other-stage', name: 'Other' },
      }),
      error: 'Stage context does not match scene.stageId',
    },
    {
      name: 'oversized viewport',
      request: previewRequest({
        ...previewPayload(),
        viewport: { width: 4096, height: 4096, deviceScaleFactor: 2 },
      }),
      error: 'pixel limit',
    },
  ])('maps $name to HTTP 400 before rendering', async ({ request, error }) => {
    const render = vi.fn<PreviewRenderer['render']>();
    const response = await appWith({ render }).fetch(request);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining(error) });
    expect(render).not.toHaveBeenCalled();
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['missing-type', {}],
  ])('rejects a $name canvas element with HTTP 400, never 500', async (_name, element) => {
    const payload = {
      ...previewPayload(),
      scene: {
        ...previewPayload().scene,
        content: {
          ...previewPayload().scene.content,
          canvas: { ...previewPayload().scene.content.canvas, elements: [element] },
        },
      },
    };
    // JSON.stringify canonicalizes an undefined array slot to null. The unit
    // test exercises the exact in-memory undefined value as well.
    const request = previewRequest(payload);
    const render = vi.fn<PreviewRenderer['render']>();

    const response = await appWith({ render }).fetch(request);

    expect(response.status).toBe(400);
    expect(response.status).not.toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('/content/canvas/elements/0'),
    });
    expect(render).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'an empty slide canvas',
      payload: {
        ...previewPayload(),
        scene: {
          ...previewPayload().scene,
          content: {
            ...previewPayload().scene.content,
            canvas: { ...previewPayload().scene.content.canvas, elements: [] },
          },
        },
      },
      error: 'no renderable elements',
    },
    {
      name: 'a slide with a non-data asset reference',
      payload: {
        ...previewPayload(),
        scene: {
          ...previewPayload().scene,
          content: {
            ...previewPayload().scene.content,
            canvas: {
              ...previewPayload().scene.content.canvas,
              elements: [{ id: 'image-1', type: 'image', src: 'asset_opaque_1' }],
            },
          },
        },
      },
      error: 'Scene is not self-contained: 1 slide media reference(s) must use data: URLs',
    },
    {
      name: 'URL-only interactive content',
      payload: {
        ...previewPayload(),
        scene: {
          ...previewPayload().scene,
          type: 'interactive',
          content: { type: 'interactive', url: '/widget.html' },
        },
      },
      error: 'non-empty embedded HTML',
    },
    {
      name: 'interactive HTML with an external dependency',
      payload: {
        ...previewPayload(),
        scene: {
          ...previewPayload().scene,
          type: 'interactive',
          content: {
            type: 'interactive',
            html: '<!doctype html><script src="https://cdn.example.test/game.js"></script>',
          },
        },
      },
      error:
        'Interactive HTML has 1 resource reference(s) outside the hosted libraries and data: URLs',
    },
  ])('maps $name to HTTP 422 before rendering', async ({ payload, error }) => {
    const render = vi.fn<PreviewRenderer['render']>();
    const response = await appWith({ render }).fetch(previewRequest(payload));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining(error) });
    expect(render).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'DOM depth',
      limit: MAX_INTERACTIVE_HTML_DEPTH,
      fixtureSize: MAX_INTERACTIVE_HTML_DEPTH + 1,
      html: `${'<i>'.repeat(MAX_INTERACTIVE_HTML_DEPTH + 1)}content${'</i>'.repeat(MAX_INTERACTIVE_HTML_DEPTH + 1)}`,
    },
    {
      name: 'element count',
      limit: MAX_INTERACTIVE_HTML_ELEMENTS,
      fixtureSize: MAX_INTERACTIVE_HTML_ELEMENTS + 1,
      html:
        '<!doctype html><body>' + '<i></i>'.repeat(MAX_INTERACTIVE_HTML_ELEMENTS + 1) + '</body>',
    },
  ])('rejects interactive HTML beyond the $name ceiling with HTTP 422', async (testCase) => {
    expect(testCase.fixtureSize).toBeGreaterThan(testCase.limit);
    const payload = {
      ...previewPayload(),
      scene: {
        ...previewPayload().scene,
        type: 'interactive',
        content: { type: 'interactive', html: testCase.html },
      },
    };
    const render = vi.fn<PreviewRenderer['render']>();

    const response = await appWith({ render }).fetch(previewRequest(payload));

    expect(response.status).toBe(422);
    expect(response.status).not.toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining(`maximum ${testCase.name} of ${testCase.limit}`),
    });
    expect(render).not.toHaveBeenCalled();
  });

  it('rejects a declared oversized body with HTTP 413', async () => {
    const render = vi.fn<PreviewRenderer['render']>();
    const request = previewRequest();
    request.headers.set('content-length', String(33 * 1024 * 1024));
    const response = await appWith({ render }).fetch(request);

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: 'Upload too large' });
    expect(render).not.toHaveBeenCalled();
  });

  it('caps streamed preview JSON independently of the ZIP upload limit', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(65)));
        controller.close();
      },
    });
    const request = new Request('http://test/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      duplex: 'half',
    } as RequestInit);
    const render = vi.fn<PreviewRenderer['render']>();
    const response = await appWith({ render }, new PreviewGate(8, 0), {
      previewMaxJsonBytes: 64,
    }).fetch(request);

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: 'Upload too large' });
    expect(render).not.toHaveBeenCalled();
  });

  it('rejects at admission before consuming the request body', async () => {
    const gate = new PreviewGate(1, 0);
    const release = gate.acquire('held');
    let pulls = 0;
    const body = new ReadableStream({
      pull() {
        pulls += 1;
      },
    });
    const request = new Request('http://test/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openmaic-client': 'rejected' },
      body,
      duplex: 'half',
    } as RequestInit);
    await Promise.resolve();
    const pullsBeforeFetch = pulls;

    const response = await appWith({ render: async () => new Uint8Array([1]) }, gate).fetch(
      request,
    );
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('preview queue is full'),
      reason: 'preview_queue_full',
    });
    expect(pulls).toBe(pullsBeforeFetch);
    release();
  });

  it('enforces the per-identity cap while allowing another identity', async () => {
    let finish!: () => void;
    const parked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const app = appWith(
      { render: async () => (await parked, new Uint8Array([1])) },
      new PreviewGate(8, 1),
      { previewWaitMs: 0 },
    );

    const first = app.fetch(previewRequest(previewPayload(), 'alice'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const rejected = await app.fetch(previewRequest(previewPayload(), 'alice'));
    const other = app.fetch(previewRequest(previewPayload(), 'bob'));

    expect(rejected.status).toBe(429);
    await expect(rejected.json()).resolves.toMatchObject({
      reason: 'preview_per_user_limit',
    });
    const otherResponse = await other;
    expect(otherResponse.status).toBe(429);
    await expect(otherResponse.json()).resolves.toMatchObject({ reason: 'capacity_busy' });
    finish();
    expect((await first).status).toBe(200);
  });

  it('maps renderer deadlines to 504 and other failures to 500', async () => {
    const timedOut = await appWith({
      render: async () => {
        throw new PreviewTimeoutError('Preview exceeded the deadline');
      },
    }).fetch(previewRequest());
    expect(timedOut.status).toBe(504);

    const failed = await appWith({
      render: async () => {
        throw new Error('Chromium launch failed');
      },
    }).fetch(previewRequest());
    expect(failed.status).toBe(500);
    await expect(failed.json()).resolves.toEqual({ error: 'Chromium launch failed' });
  });

  it('applies the deadline while waiting for an extraction permit', async () => {
    const extractionGate = new Semaphore(1);
    let releasePermit!: () => void;
    const held = extractionGate.run(
      () =>
        new Promise<void>((resolve) => {
          releasePermit = resolve;
        }),
    );
    await Promise.resolve();

    const render = vi.fn<PreviewRenderer['render']>(async () => new Uint8Array([1]));
    const app = appWith({ render }, new PreviewGate(8, 2), {
      extractionGate,
      previewDeadlineMs: 20,
    });
    const started = Date.now();
    const response = await app.fetch(previewRequest());

    expect(response.status).toBe(504);
    expect(Date.now() - started).toBeLessThan(500);
    expect(render).not.toHaveBeenCalled();

    releasePermit();
    await held;
    const next = await app.fetch(previewRequest());
    expect(next.status).toBe(200);
  });

  it('cancels a stalled body read when the preview deadline expires', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"version":'));
      },
      pull() {
        return new Promise<void>(() => {});
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request('http://test/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      duplex: 'half',
    } as RequestInit);
    const render = vi.fn<PreviewRenderer['render']>(async () => new Uint8Array([1]));
    const app = appWith({ render }, new PreviewGate(8, 2), { previewDeadlineMs: 20 });

    const started = Date.now();
    const response = await app.fetch(request);

    expect(response.status).toBe(504);
    expect(Date.now() - started).toBeLessThan(500);
    expect(cancelled).toBe(true);
    expect(render).not.toHaveBeenCalled();

    const next = await app.fetch(previewRequest());
    expect(next.status).toBe(200);
  });

  it('releases the extraction permit after parsing before waiting on execution', async () => {
    const finishFirst = deferred();
    let renderCalls = 0;
    const app = appWith(
      {
        render: async () => {
          renderCalls += 1;
          if (renderCalls === 1) await finishFirst.promise;
          return new Uint8Array([1]);
        },
      },
      undefined,
      { previewWaitMs: 0 },
    );

    const first = app.fetch(previewRequest(previewPayload(), 'first'));
    await waitFor(() => renderCalls === 1);

    const bytes = new TextEncoder().encode(JSON.stringify(previewPayload()));
    let offset = 0;
    let pulls = 0;
    const secondBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        const next = Math.min(offset + 32, bytes.byteLength);
        controller.enqueue(bytes.slice(offset, next));
        offset = next;
      },
    });
    const secondRequest = new Request('http://test/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openmaic-client': 'second' },
      body: secondBody,
      duplex: 'half',
    } as RequestInit);
    await Promise.resolve();
    const pullsBeforeFetch = pulls;
    const second = app.fetch(secondRequest);

    const secondResponse = await second;
    expect(renderCalls).toBe(1);
    expect(pulls).toBeGreaterThan(pullsBeforeFetch);
    expect(secondResponse.status).toBe(429);
    await expect(secondResponse.json()).resolves.toMatchObject({ reason: 'capacity_busy' });

    finishFirst.resolve();
    expect((await first).status).toBe(200);
    expect(renderCalls).toBe(1);
  });

  it('serves a preview while a video render holds the export execution slot', async () => {
    const videoStarted = deferred();
    const finishVideo = deferred();
    const executor: RenderExecutor = {
      async execute() {
        videoStarted.resolve();
        await finishVideo.promise;
        return { status: 'succeeded' };
      },
    };
    const jobs = createMemoryJobStore();
    const artifacts = createMemoryArtifactStore().store;
    const coordinator = new RenderCoordinator(executor, jobs, artifacts, { maxConcurrency: 1 });
    const videoId = await submitRender(
      coordinator,
      'video-user',
      '/tmp/openmaic-preview-route-video-test',
      { fps: 30, quality: 'standard', format: 'mp4' },
    );
    await videoStarted.promise;

    const render = vi.fn<PreviewRenderer['render']>(async () => new Uint8Array([1]));
    const app = createApp({
      jobs,
      artifacts,
      coordinator,
      extractionGate: new Semaphore(1),
      previewRenderer: { render },
      previewDeadlineMs: 1_000,
    });
    try {
      const preview = await app.fetch(previewRequest());
      expect(preview.status).toBe(200);
      expect(preview.headers.get('content-type')).toBe('image/png');
      expect(new Uint8Array(await preview.arrayBuffer())).toEqual(new Uint8Array([1]));
      expect((await jobs.get(videoId))?.status).toBe('running');
    } finally {
      finishVideo.resolve();
    }
    await waitUntil(
      async () => (await jobs.get(videoId))?.status === 'succeeded' || null,
      'video completion',
    );
  });

  it('starts an export while a preview burst saturates its own execution slot', async () => {
    const previewStarted = deferred();
    const finishPreview = deferred();
    const finishVideo = deferred();
    const jobs = createMemoryJobStore();
    const artifacts = createMemoryArtifactStore().store;
    const coordinator = new RenderCoordinator(
      {
        async execute() {
          await finishVideo.promise;
          return { status: 'succeeded' };
        },
      },
      jobs,
      artifacts,
      { maxConcurrency: 1 },
    );
    const app = createApp({
      jobs,
      artifacts,
      coordinator,
      extractionGate: new Semaphore(1),
      previewWaitMs: 0,
      previewRenderer: {
        async render() {
          previewStarted.resolve();
          await finishPreview.promise;
          return new Uint8Array([1]);
        },
      },
    });
    const preview = app.fetch(previewRequest());
    await previewStarted.promise;

    try {
      const burst = await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          app.fetch(previewRequest(previewPayload(), `burst-${index}`)),
        ),
      );
      for (const response of burst) {
        expect(response.status).toBe(429);
        await expect(response.json()).resolves.toMatchObject({ reason: 'capacity_busy' });
      }
      const videoId = await submitRender(
        coordinator,
        'video-user',
        '/tmp/openmaic-preview-burst-video-test',
        { fps: 30, quality: 'standard', format: 'mp4' },
      );
      await waitUntil(
        async () => (await jobs.get(videoId))?.status === 'running' || null,
        'export to start while preview is running',
      );
    } finally {
      finishPreview.resolve();
      finishVideo.resolve();
      expect((await preview).status).toBe(200);
    }
  });

  it('uses the configured preview concurrency and fast-fails beyond it', async () => {
    const finish = deferred();
    let running = 0;
    const app = appWith(
      {
        async render() {
          running += 1;
          try {
            await finish.promise;
            return new Uint8Array([1]);
          } finally {
            running -= 1;
          }
        },
      },
      undefined,
      { previewExecutionGate: new Semaphore(2), previewWaitMs: 0 },
    );
    const first = app.fetch(previewRequest(previewPayload(), 'first'));
    const second = app.fetch(previewRequest(previewPayload(), 'second'));
    try {
      await waitFor(() => running === 2);
      const rejected = await app.fetch(previewRequest(previewPayload(), 'third'));
      expect(rejected.status).toBe(429);
      await expect(rejected.json()).resolves.toMatchObject({ reason: 'capacity_busy' });
      expect(running).toBe(2);
    } finally {
      finish.resolve();
      await Promise.all([first, second]);
    }
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect((await app.fetch(previewRequest())).status).toBe(200);
  });

  function setupWaitingPreview(previewDeadlineMs = 5_000, previewWaitMs = 2_000) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const previewExecutionGate = new Semaphore(1);
    const release = previewExecutionGate.tryAcquire()!;
    const waitForExecution = vi.spyOn(previewExecutionGate, 'run');
    const render = vi.fn<PreviewRenderer['render']>(async () => new Uint8Array([137, 80, 78, 71]));
    const onEvent = vi.fn();
    const app = appWith({ render }, new PreviewGate(8, 0), {
      previewExecutionGate,
      previewWaitMs,
      previewDeadlineMs,
      onEvent,
    });
    const abort = new AbortController();
    const preview = app.fetch(new Request(previewRequest(), { signal: abort.signal }));
    return {
      app,
      preview,
      release,
      abort,
      previewExecutionGate,
      waitForExecution,
      render,
      onEvent,
    };
  }

  it('waits in FIFO order for a slot and renders with the remaining deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const previewExecutionGate = new Semaphore(1);
    const releaseInitial = previewExecutionGate.tryAcquire()!;
    const rendered: Array<{ id: string; deadlineMs: number }> = [];
    const render = vi.fn<PreviewRenderer['render']>(async (request) => {
      rendered.push({ id: request.scene.id, deadlineMs: request.deadlineMs });
      return new Uint8Array([137, 80, 78, 71]);
    });
    const app = appWith({ render }, new PreviewGate(8, 0), {
      previewExecutionGate,
      previewWaitMs: 2_000,
      previewDeadlineMs: 5_000,
    });

    const firstPayload = previewPayload();
    const secondPayload = {
      ...previewPayload(),
      scene: { ...previewPayload().scene, id: 'scene-2' },
    };
    const first = app.fetch(previewRequest(firstPayload, 'user-1'));
    await vi.advanceTimersByTimeAsync(100);
    const second = app.fetch(previewRequest(secondPayload, 'user-2'));
    await vi.advanceTimersByTimeAsync(1_400);
    expect(render).not.toHaveBeenCalled();

    releaseInitial();
    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);
    expect(rendered).toEqual([
      { id: 'scene-1', deadlineMs: 3_500 },
      { id: 'scene-2', deadlineMs: 3_600 },
    ]);
  });

  it.each([
    { result: 'busy_timeout', deadline: 5_000, elapsed: 2_000, status: 429 },
    { result: 'deadline', deadline: 1_000, elapsed: 1_000, status: 504 },
    { result: 'aborted', deadline: 5_000, elapsed: 500, status: 500 },
  ])('removes a waiting preview on $result without releasing the held slot', async (test) => {
    const { preview, release, abort, previewExecutionGate, waitForExecution, render, onEvent } =
      setupWaitingPreview(test.deadline);
    await vi.advanceTimersByTimeAsync(0);
    expect(waitForExecution).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(test.elapsed);
    if (test.result === 'aborted') abort.abort();

    const response = await preview;
    expect(response.status).toBe(test.status);
    if (test.result === 'busy_timeout') {
      await expect(response.json()).resolves.toEqual({
        error: 'Timed out waiting for preview capacity; retry shortly.',
        reason: 'capacity_busy',
      });
      expect(onEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'render_admission_rejected',
          route: '/preview',
          reason: 'capacity_busy',
          status: 429,
        }),
      );
    }
    expect(previewExecutionGate.tryAcquire()).toBeUndefined();
    release();
    const nextRelease = previewExecutionGate.tryAcquire();
    expect(nextRelease).toBeTypeOf('function');
    expect(previewExecutionGate.tryAcquire()).toBeUndefined();
    nextRelease?.();
    expect(render).not.toHaveBeenCalled();
  });

  it('disables waiting when previewWaitMs is 0 while still rendering when a slot is free', async () => {
    const previewExecutionGate = new Semaphore(1);
    const render = vi.fn<PreviewRenderer['render']>(async () => new Uint8Array([137, 80, 78, 71]));
    const app = appWith({ render }, new PreviewGate(8, 0), {
      previewExecutionGate,
      previewWaitMs: 0,
    });

    const free = await app.fetch(previewRequest());
    expect(free.status).toBe(200);
    expect(render).toHaveBeenCalledOnce();

    const release = previewExecutionGate.tryAcquire()!;
    try {
      const busy = await app.fetch(previewRequest());
      expect(busy.status).toBe(429);
      await expect(busy.json()).resolves.toEqual({
        error: 'Timed out waiting for preview capacity; retry shortly.',
        reason: 'capacity_busy',
      });
      expect(render).toHaveBeenCalledOnce();
    } finally {
      release();
    }
  });

  it('aborts rendering and releases admission when the client disconnects', async () => {
    const rendering = deferred();
    let calls = 0;
    const render = vi.fn<PreviewRenderer['render']>(async ({ signal }) => {
      calls += 1;
      if (calls > 1) return new Uint8Array([1]);
      rendering.resolve();
      return new Promise<Uint8Array>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const app = appWith({ render }, new PreviewGate(1, 0));
    const disconnected = new AbortController();
    const request = previewRequest();
    const abortableRequest = new Request(request, { signal: disconnected.signal });
    const responsePromise = app.fetch(abortableRequest);
    await rendering.promise;

    disconnected.abort(new Error('client disconnected'));
    const response = await responsePromise;
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'client disconnected' });

    expect((await app.fetch(previewRequest())).status).toBe(200);
  });

  it.each(['failure', 'deadline'])(
    'releases preview execution capacity after a renderer %s',
    async (outcome) => {
      let calls = 0;
      const app = appWith(
        {
          async render({ signal }) {
            calls += 1;
            if (calls > 1) return new Uint8Array([1]);
            if (outcome === 'failure') throw new Error('Chromium launch failed');
            return new Promise<Uint8Array>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          },
        },
        new PreviewGate(1, 0),
        { previewDeadlineMs: 20 },
      );

      const failed = await app.fetch(previewRequest());
      expect(failed.status).toBe(outcome === 'deadline' ? 504 : 500);
      expect((await app.fetch(previewRequest())).status).toBe(200);
    },
  );
});

it('only opts into requested table/text measurements and keeps the original PNG response body', async () => {
  const tableKey = 'x-openmaic-table-bounds';
  const textKey = 'x-openmaic-text-bounds';
  const tableHeader = JSON.stringify({ renderer: '0.1.14', boxes: [[0, 10, 5, 120, 74]] });
  const textHeader = JSON.stringify({ renderer: '0.1.14', boxes: [[0, 10, 5, 120, 174]] });
  const app = appWith({
    async render(request) {
      request.onTableBounds?.(tableHeader);
      request.onTextBounds?.(textHeader);
      return new Uint8Array([137, 80, 78, 71]);
    },
  });
  for (const mode of ['none', 'table', 'text', 'both', 'unknown']) {
    const req = previewRequest();
    if (mode === 'table' || mode === 'both') req.headers.set(tableKey, 'v1');
    if (mode === 'text' || mode === 'both') req.headers.set(textKey, 'v1');
    if (mode === 'unknown') {
      req.headers.set(textKey, 'unknown');
      req.headers.set(tableKey, 'unknown');
    }
    const response = await app.fetch(req);
    expect(response.status).toBe(200);
    expect(response.headers.get(tableKey)).toBe(
      mode === 'table' || mode === 'both' ? tableHeader : null,
    );
    expect(response.headers.get(textKey)).toBe(
      mode === 'text' || mode === 'both' ? textHeader : null,
    );
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
  }
});

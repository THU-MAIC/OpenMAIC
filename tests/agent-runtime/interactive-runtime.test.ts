import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inlineHtmlAssets } from '@/lib/export/inline-assets';
import { proxyFetch } from '@/lib/server/proxy-fetch';
import type { Scene } from '@/lib/types/stage';
import {
  createInteractiveRuntimeClient,
  interactiveRuntimeFeedback,
} from '@/lib/server/agent-runtime/interactive-runtime';

vi.mock('@/lib/export/inline-assets', () => ({ inlineHtmlAssets: vi.fn() }));
vi.mock('@/lib/server/proxy-fetch', () => ({ proxyFetch: vi.fn() }));

const html = '<script src="/vendor/interactive/chart.js@4.4.8/dist/chart.umd.js"></script>';
const stage = { id: 'stage', name: 'Course' };
const scene: Extract<Scene, { type: 'interactive' }> = {
  id: 'scene',
  stageId: stage.id,
  order: 1,
  type: 'interactive',
  title: 'Scene',
  content: { type: 'interactive', html },
  actions: [{ id: 'reveal', type: 'widget_reveal', target: '#part' }],
};

beforeEach(() => {
  vi.stubEnv('RENDER_SERVICE_URL', 'https://render.example');
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllEnvs());

describe('interactive runtime client', () => {
  it('posts the original scene and signal without inlining its HTML', async () => {
    const signal = new AbortController().signal;
    vi.mocked(proxyFetch).mockResolvedValueOnce(Response.json({ errors: [] }));

    await expect(createInteractiveRuntimeClient('owner')!(scene, stage, signal)).resolves.toEqual(
      [],
    );

    expect(inlineHtmlAssets).not.toHaveBeenCalled();
    expect(proxyFetch).toHaveBeenCalledExactlyOnceWith(
      'https://render.example/interactive-runtime-check',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-openmaic-client': 'owner' },
        body: JSON.stringify({
          version: 1,
          scene,
          stage,
          viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
        }),
        signal,
      },
    );
  });

  it('skips the POST if the caller already aborted', async () => {
    const error = new Error('Cancelled');
    await expect(
      createInteractiveRuntimeClient('owner')!(scene, stage, AbortSignal.abort(error)),
    ).rejects.toBe(error);
    expect(proxyFetch).not.toHaveBeenCalled();
  });

  it('keeps the six-second deadline and cancels an active check with the caller', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      vi.mocked(proxyFetch).mockImplementationOnce(() => new Promise(() => {}));
      const caller = new AbortController();
      const feedback = interactiveRuntimeFeedback(
        createInteractiveRuntimeClient('owner'),
        scene,
        stage,
        caller.signal,
      );
      expect(timeout).toHaveBeenCalledWith(6_000);
      const requestSignal = vi.mocked(proxyFetch).mock.calls[0]?.[1]?.signal;
      expect(requestSignal?.aborted).toBe(false);
      caller.abort();
      expect(requestSignal?.aborted).toBe(true);
      await expect(feedback).resolves.toBe('\nInteractive page runtime was not checked.');
    } finally {
      timeout.mockRestore();
    }
  });

  it('reports the reason and up to five bounded resource references for HTTP 422', async () => {
    const longUrl = `https://example.com/${'x'.repeat(200)}`;
    vi.mocked(proxyFetch).mockResolvedValueOnce(
      Response.json(
        {
          error: 'Disallowed resource references\n' + 'x'.repeat(200),
          rejectedReferences: [
            longUrl,
            'https://example.com/second',
            null,
            'https://example.com/third',
            'https://example.com/fourth',
            'https://example.com/fifth',
            'https://example.com/sixth',
          ],
        },
        { status: 422 },
      ),
    );

    const feedback = await interactiveRuntimeFeedback(
      createInteractiveRuntimeClient('owner'),
      scene,
      stage,
    );

    expect(feedback).toContain('rejected this interactive page (HTTP 422)');
    expect(feedback).toContain('Use patch_stage');
    expect(feedback).toContain('remove the references or switch to hosted libraries');
    const details = feedback.split('\n').filter((line) => line.startsWith('- '));
    expect(details).toHaveLength(6);
    expect(details[0]).toMatch(/^- Disallowed resource references x+\.\.\.$/);
    expect(details[1]).toBe(`- ${longUrl.slice(0, 175)}...`);
    expect(details[5]).toBe('- https://example.com/fifth');
    expect(details.every((line) => line.length <= 180)).toBe(true);
  });

  it('passes through a reason-only HTTP 422', async () => {
    const error = 'Interactive HTML exceeds the maximum DOM depth of 100';
    vi.mocked(proxyFetch).mockResolvedValueOnce(Response.json({ error }, { status: 422 }));

    const feedback = await interactiveRuntimeFeedback(
      createInteractiveRuntimeClient('owner'),
      scene,
      stage,
    );
    expect(feedback).toContain(`\n- ${error}\n`);
    expect(feedback).toContain('Use patch_stage');
  });

  it.each([
    ['Element limit exceeded', 'Element limit exceeded'],
    ['{"error":', '{"error":'],
    ['', 'The render service provided no rejection details.'],
    ['{"error":17,"rejectedReferences":true}', 'The render service provided no rejection details.'],
  ])('keeps HTTP 422 actionable for the response body %j', async (body, detail) => {
    vi.mocked(proxyFetch).mockResolvedValueOnce(new Response(body, { status: 422 }));

    const feedback = await interactiveRuntimeFeedback(
      createInteractiveRuntimeClient('owner'),
      scene,
      stage,
    );
    expect(feedback).toContain(`\n- ${detail}\n`);
    expect(feedback).toContain('Use patch_stage');
  });

  it.each([429, 500, 504])('keeps HTTP %i feedback best-effort', async (status) => {
    vi.mocked(proxyFetch).mockResolvedValueOnce(new Response(null, { status }));
    await expect(
      interactiveRuntimeFeedback(createInteractiveRuntimeClient('owner'), scene, stage),
    ).resolves.toBe('\nInteractive page runtime was not checked.');
  });

  it('keeps network failures best-effort', async () => {
    vi.mocked(proxyFetch).mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(
      interactiveRuntimeFeedback(createInteractiveRuntimeClient('owner'), scene, stage),
    ).resolves.toBe('\nInteractive page runtime was not checked.');
  });

  it('stops waiting for an unresponsive render service at the six-second deadline', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    try {
      vi.mocked(proxyFetch).mockImplementationOnce(() => new Promise(() => {}));
      const feedback = interactiveRuntimeFeedback(
        createInteractiveRuntimeClient('owner'),
        scene,
        stage,
      );
      expect(timeout).toHaveBeenCalledWith(6_000);
      deadline.abort(new DOMException('Deadline expired', 'TimeoutError'));
      await expect(feedback).resolves.toBe('\nInteractive page runtime was not checked.');
    } finally {
      timeout.mockRestore();
    }
  });
});

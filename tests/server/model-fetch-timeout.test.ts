import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchModels, ModelFetchError } from '@/lib/server/model-fetch';

function stalled(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function successful() {
  return Response.json({ data: [{ id: 'model' }] });
}

/** A 200 whose body never arrives; the request signal errors it, as undici does. */
function stalledBody(signal: AbortSignal): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (signal.aborted) controller.error(signal.reason);
        else
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
    }),
    { status: 200 },
  );
}

/** A 200 whose JSON body arrives after `delayMs`. */
function delayedJson(value: unknown, delayMs: number): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(JSON.stringify(value)));
          controller.close();
        }, delayMs);
      },
    }),
    { status: 200 },
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('model discovery deadlines and retries', () => {
  it.each(['headers', 'body'])(
    'bounds stalled %s across both attempts to 30 seconds',
    async (phase) => {
      vi.useFakeTimers();
      const signals: AbortSignal[] = [];
      const fetchMock = vi.fn((_url, init) => {
        const signal = init.signal as AbortSignal;
        signals.push(signal);
        if (phase === 'headers') return stalled(signal);
        return Promise.resolve(stalledBody(signal));
      });
      const result = fetchModels('https://example.com', '', {
        fetchImpl: fetchMock as never,
      }).catch((error) => error);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(signals[0].aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(signals[0].aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await result).toMatchObject({ name: 'TimeoutError' });
      expect(signals.every((s) => s.aborted)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('uses one deadline for headers plus body, and succeeds on its single retry', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn(async (_url, init) => {
      signals.push(init.signal);
      if (signals.length === 2) return successful();
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      return stalledBody(init.signal);
    });
    const result = fetchModels('https://example.com', '', { fetchImpl: fetchMock as never });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await result).toEqual([{ id: 'model', ownedBy: undefined }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signals[0].aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows a slow successful body within the original 15-second allowance', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => delayedJson({ data: [{ id: 'slow' }] }, 14_999));
    const result = fetchModels('https://example.com', '', { fetchImpl: fetchMock as never });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(await result).toEqual([{ id: 'slow', ownedBy: undefined }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([401, 403, 500])(
    'preserves terminal HTTP %i without reading its stalled error body',
    async (status) => {
      vi.useFakeTimers();
      const fetchMock = vi.fn(async (_url, init) => ({
        ok: false,
        status,
        text: () => stalled(init.signal),
      }));
      const result = fetchModels('https://example.com', '', {
        fetchImpl: fetchMock as never,
      }).catch((error) => error);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await result).toBeInstanceOf(ModelFetchError);
      expect(await result).toMatchObject({ status });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('retries a transport failure once', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(successful());
    expect(
      await fetchModels('https://example.com', '', { fetchImpl: fetchMock as never }),
    ).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry malformed JSON and does not surface the parser message', async () => {
    const fetchMock = vi.fn(async () => new Response('{"data": [bad JSON', { status: 200 }));
    await expect(
      fetchModels('https://example.com', '', { fetchImpl: fetchMock as never }),
    ).rejects.toMatchObject({
      name: 'ModelFetchError',
      message: 'The model list response is not valid JSON',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not restart the total budget when moving to a fallback URL', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url, init) => {
      if (fetchMock.mock.calls.length === 1) {
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        return { ok: false, status: 404 };
      }
      return stalledBody(init.signal);
    });
    const result = fetchModels('https://example.com/anthropic', '', {
      fetchImpl: fetchMock as never,
    }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toMatchObject({ name: 'TimeoutError' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      'https://example.com/anthropic/v1/models',
      'https://example.com/v1/models',
      'https://example.com/v1/models',
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

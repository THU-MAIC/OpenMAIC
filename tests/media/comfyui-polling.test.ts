import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { generateWithComfyuiImage } from '@/lib/media/adapters/comfyui-image-adapter';
import type { MediaProviderFetch } from '@/lib/media/types';
import { callMediaProvider } from '@/lib/server/media-provider-fetch';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // The adapter loads its workflow from the app's own origin.
  vi.stubGlobal('window', { location: { origin: 'http://localhost:3000' } });
  const workflow = readFileSync(resolve(__dirname, '../../public/comfyui-workflow.json'), 'utf8');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(workflow)),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps waiting for an image when the connection breaks between two polls', async () => {
  const done = {
    p1: {
      status: { status_str: 'success', completed: true },
      outputs: { 9: { images: [{ filename: 'a.png', subfolder: '', type: 'output' }] } },
    },
  };
  const polls: (() => Response)[] = [
    () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    },
    () => new Response('busy', { status: 503 }),
    () => Response.json(done),
  ];
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/prompt')) return Response.json({ prompt_id: 'p1', number: 0 });
    if (url.includes('/history/')) return polls.shift()!();
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  });
  const image = callMediaProvider(
    {
      providerId: 'comfyui-image' as const,
      apiKey: '',
      baseUrl: 'http://comfy.example',
      model: 'comfyui-workflow.json',
      fetchImpl: fetchImpl as MediaProviderFetch,
    },
    (config) => generateWithComfyuiImage(config, { prompt: 'a leaf' }),
  );
  // The answers are read between the waits.
  while (fetchImpl.mock.calls.length < 5) {
    await vi.advanceTimersByTimeAsync(1_500);
    await new Promise((read) => setImmediate(read));
  }
  expect((await image).base64).toBeTruthy();
  expect(polls).toEqual([]);
});

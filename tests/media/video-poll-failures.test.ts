import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { generateWithGrokVideo } from '@/lib/media/adapters/grok-video-adapter';
import { generateWithHappyHorse } from '@/lib/media/adapters/happyhorse-adapter';
import { generateWithKling } from '@/lib/media/adapters/kling-adapter';
import { generateWithMiniMaxVideo } from '@/lib/media/adapters/minimax-video-adapter';
import { generateWithOliveVideo } from '@/lib/media/adapters/olive-video-adapter';
import { generateWithOpenRouterVideo } from '@/lib/media/adapters/openrouter-video-adapter';
import { generateWithSeedance } from '@/lib/media/adapters/seedance-adapter';
import type { MediaProviderFetch, VideoGenerationConfig } from '@/lib/media/types';
import { callMediaProvider } from '@/lib/server/media-provider-fetch';

type Answer = () => Response;

const url = 'https://cdn.example.com/clip.mp4';
const json = (body: unknown): Answer => {
  return () => Response.json(body);
};
const refused = (status: number): Answer => {
  return () => new Response('busy', { status });
};
const dropped: Answer = () => {
  throw new TypeError('fetch failed', { cause: new Error('read ECONNRESET') });
};
const page: Answer = () => new Response('<html>One moment, please</html>');

/** What each provider answers to the submission, and to the requests once the task is finished. */
const providers = {
  seedance: {
    generate: generateWithSeedance,
    submitted: { id: 'task-1' },
    finished: [json({ status: 'succeeded', content: { video_url: url } })],
  },
  kling: {
    generate: generateWithKling,
    submitted: { code: 0, data: { task_id: 'task-1' } },
    finished: [
      json({ code: 0, data: { task_status: 'succeed', task_result: { videos: [{ url }] } } }),
    ],
  },
  happyhorse: {
    generate: generateWithHappyHorse,
    submitted: { output: { task_id: 'task-1' } },
    finished: [json({ output: { task_status: 'SUCCEEDED', video_url: url } })],
  },
  'grok-video': {
    generate: generateWithGrokVideo,
    submitted: { request_id: 'task-1' },
    finished: [json({ status: 'done', video: { url } })],
  },
  'minimax-video': {
    generate: generateWithMiniMaxVideo,
    submitted: { task_id: 'task-1', base_resp: { status_code: 0 } },
    finished: [
      json({ status: 'Success', file_id: 'file-1' }),
      json({ base_resp: { status_code: 0 }, file: { download_url: url } }),
    ],
  },
  'olive-video': {
    generate: generateWithOliveVideo,
    submitted: { id: 'task-1' },
    finished: [json({ status: 'completed', url })],
  },
  'openrouter-video': {
    generate: generateWithOpenRouterVideo,
    submitted: { id: 'task-1', status: 'pending' },
    finished: [json({ status: 'completed' }), () => new Response(new Uint8Array([1, 2, 3]))],
  },
};
type ProviderId = keyof typeof providers;
const providerIds = Object.keys(providers) as ProviderId[];

/** Generates a video as the server does while the provider gives these answers. */
async function generateVideo(providerId: ProviderId, answers: Answer[]) {
  const { generate, submitted } = providers[providerId];
  const fetchImpl = vi.fn<MediaProviderFetch>(async (_input, init) =>
    init?.method === 'POST' ? Response.json(submitted) : answers.shift()!(),
  );
  const config: VideoGenerationConfig = {
    providerId,
    apiKey: 'access:secret',
    model: 'a-model',
    fetchImpl,
  };
  const video = callMediaProvider(config, (watched) =>
    generate(watched, { prompt: 'a paper city' }),
  );
  let settled = false;
  void video.finally(() => (settled = true)).catch(() => undefined);
  // The answers are read between the waits.
  while (!settled) {
    await vi.advanceTimersByTimeAsync(10_000);
    await new Promise((read) => setImmediate(read));
  }
  const requests = fetchImpl.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${url}`);
  const submissions = requests.filter((request) => request.startsWith('POST'));
  return { video, submissions, polls: requests.slice(1) };
}

const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

beforeEach(() => {
  log.mockClear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

it.each(providerIds)(
  'waits on the same %s task when polls fail for a passing reason',
  async (id) => {
    const failures = [dropped, page, refused(408), refused(429), refused(502)];
    const answers = [...failures, ...providers[id].finished];

    const { video, submissions, polls } = await generateVideo(id, answers);

    await expect(video).resolves.toHaveProperty('url');
    expect(submissions).toHaveLength(1);
    expect(polls[0]).toContain('task-1');
    expect(polls.slice(0, 6)).toEqual(Array(6).fill(polls[0]));
    expect(answers).toEqual([]);
    expect(log).toHaveBeenCalledTimes(failures.length);
    expect(log.mock.calls[0]![0]).toContain('task task-1 failed: Error: read ECONNRESET');
  },
);

it.each(['minimax-video', 'openrouter-video'] as const)(
  'asks again when the clip of a finished %s task cannot be fetched yet',
  async (id) => {
    const [done, clip] = providers[id].finished;

    const { video, submissions } = await generateVideo(id, [done, refused(503), done, clip]);

    await expect(video).resolves.toHaveProperty('url');
    expect(submissions).toHaveLength(1);
  },
);

it.each(providerIds)('names the %s task and stops when a poll is refused', async (id) => {
  for (const status of [400, 401, 403, 404]) {
    const answers = [refused(status), ...providers[id].finished];

    const { video } = await generateVideo(id, answers);

    await expect(video).rejects.toThrow(`(${status})`);
    expect(log.mock.lastCall![0]).toMatch(new RegExp(`task task-1 failed: .*\\(${status}\\)`));
    expect(answers).toHaveLength(providers[id].finished.length);
  }
});

it.each(['olive-video', 'openrouter-video'] as const)(
  'names the %s task when it does not finish in time',
  async (id) => {
    const { video } = await generateVideo(id, Array(90).fill(json({ status: 'in_progress' })));

    await expect(video).rejects.toThrow('(task: task-1)');
  },
);

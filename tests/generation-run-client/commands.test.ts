import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { retryRun } from '@/lib/generation-run-client/api';
import {
  confirmOutline,
  resetCommandIds,
  retryPausedRun,
  retryRunMedia,
} from '@/lib/generation-run-client/commands';
import { viewFromSnapshot, applyRunEvent } from '@/lib/generation-run-client/reducer';

import { event, outline, snapshot } from './fixtures';

const fetchMock = vi.fn();

beforeEach(() => {
  resetCommandIds();
  fetchMock.mockReset();
  fetchMock.mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          idempotencyKey: 'k',
          duplicate: false,
          resource: { type: 'generation', id: 'run-AAAAAAAAAAAAAAAA' },
          seq: 50,
        }),
        { status: 202 },
      ),
  );
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function sent(): Array<{ url: string; key: string; body: Record<string, unknown> }> {
  return fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    key: new Headers((init as RequestInit).headers).get('idempotency-key')!,
    body: JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>,
  }));
}

const ready = {
  outlines: [outline(1), outline(2)],
  languageDirective: 'en',
  taskEngineMode: false,
  revision: 3,
};

describe('run commands', () => {
  it('confirms an outline with one command id per revision and edit', async () => {
    const view = viewFromSnapshot(
      snapshot({ state: 'awaiting_outline_confirmation', seq: 9, outline: ready }),
    );
    await confirmOutline(view);
    await confirmOutline(view);
    const edit = [outline(1, 'Edited')];
    await confirmOutline(view, edit);
    const [first, second, edited] = sent();
    expect(first!.url).toBe('/api/v1/generations/run-AAAAAAAAAAAAAAAA/confirm-outline');
    expect(first!.body).toEqual({ outlineRevision: 3 });
    expect(second!.key).toBe(first!.key);
    expect(edited!.key).not.toBe(first!.key);
    expect(edited!.body.outlines).toEqual(edit);
  });

  it('retries a pause with one command id per failure, and answers the command seq', async () => {
    let view = viewFromSnapshot(snapshot({ state: 'generating', seq: 10, outline: ready }));
    view = applyRunEvent(view, event(11, 'step_failed', { step: 'scene:0:content', message: 'x' }));
    view = applyRunEvent(view, event(12, 'state', { state: 'paused', step: 'scene:0:content' }));
    expect(await retryPausedRun(view)).toBe(50);
    // A media event during the pause does not make the same Retry a new command.
    view = applyRunEvent(
      view,
      event(13, 'media', { elementId: 'gen_img_1', mediaType: 'image', status: 'done' }),
    );
    await retryPausedRun(view);
    // The next failure is a new Retry.
    view = applyRunEvent(
      view,
      event(14, 'step_failed', { step: 'scene:0:content', message: 'again' }),
    );
    await retryPausedRun(view);
    const [a, b, c] = sent();
    expect(a!.url).toBe('/api/v1/generations/run-AAAAAAAAAAAAAAAA/retry');
    expect(a!.body).toEqual({});
    expect(b!.key).toBe(a!.key);
    expect(c!.key).not.toBe(a!.key);
  });

  it('retries one media element by its failure', async () => {
    let view = viewFromSnapshot(snapshot({ state: 'completed', seq: 10, outline: ready }));
    view = applyRunEvent(
      view,
      event(11, 'media', {
        elementId: 'gen_img_1',
        mediaType: 'image',
        status: 'failed',
        retryable: true,
      }),
    );
    await retryRunMedia(view, 'gen_img_1');
    await retryRunMedia(view, 'gen_img_1');
    view = applyRunEvent(
      view,
      event(12, 'media', { elementId: 'gen_img_1', mediaType: 'image', status: 'pending' }),
    );
    view = applyRunEvent(
      view,
      event(13, 'media', {
        elementId: 'gen_img_1',
        mediaType: 'image',
        status: 'failed',
        retryable: true,
      }),
    );
    await retryRunMedia(view, 'gen_img_1');
    const [a, b, c] = sent();
    expect(a!.body).toEqual({ media: { elementId: 'gen_img_1' } });
    expect(b!.key).toBe(a!.key);
    expect(c!.key).not.toBe(a!.key);
  });

  it('says of a refused Retry what was not made', async () => {
    const refused = () =>
      new Response(JSON.stringify({ error: { code: 'QUOTA', message: 'Used up' } }), {
        status: 402,
      });
    fetchMock.mockImplementation(async () => refused());
    await expect(
      retryRun('run-1', { commandId: 'a', media: { elementId: 'gen_img_1' } }),
    ).rejects.toMatchObject({
      errorCode: 'QUOTA',
      fallbackKey: 'generation.mediaGenerationFailed',
    });
    await expect(retryRun('run-1', { commandId: 'b' })).rejects.toMatchObject({
      errorCode: 'QUOTA',
      fallbackKey: 'generation.sceneGenerateFailed',
    });
  });

  it('surfaces the route error code', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: { code: 'RUN_STATE_CONFLICT', message: 'The run is generating, not paused' },
        }),
        { status: 409 },
      ),
    );
    const view = viewFromSnapshot(
      snapshot({ state: 'paused', seq: 4, error: { step: 'agents', message: 'x' } }),
    );
    await expect(retryPausedRun(view)).rejects.toMatchObject({
      status: 409,
      errorCode: 'RUN_STATE_CONFLICT',
    });
  });
});

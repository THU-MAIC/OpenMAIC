// @vitest-environment jsdom

/**
 * Failed media of a course no generation run produced: Retry sends the
 * media-only command, and the classroom shows the run's progress and failure
 * as it does for an ordinary run, also when it is opened while the run works.
 *
 * The hook, the store and the Retry are real; the Runtime is a `fetch` double.
 * jsdom has no `EventSource`, so the run is read by polling its snapshot.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/device-storage/database', () => ({
  mediaFileKey: (stageId: string, ref: string) => `${stageId}:${ref}`,
  db: {
    mediaFiles: {
      put: async () => {},
      delete: async () => {},
      get: async () => undefined,
      where: () => ({ equals: () => ({ toArray: async () => [] }) }),
    },
  },
}));

import { noteStageGenerationOwnership } from '@/lib/classroom/generation-permission';
import { offerOutstandingMediaRetries } from '@/lib/classroom/load-classroom';
import { resetCommandIds } from '@/lib/generation-run-client/commands';
import type { RunMediaView, RunSnapshot } from '@/lib/generation-run-client/types';
import { useCourseMediaRuns } from '@/lib/generation-run-client/use-course-media-runs';
import { getClientTranslation } from '@/lib/i18n';
import { retryMediaTask } from '@/lib/media/media-orchestrator';
import { useMediaGenerationStore } from '@/lib/store/media-generation';
import { useStageStore } from '@/lib/store/stage';

import { setModelSettingsViewForTests } from '../helpers/model-settings-view';
import { outline, snapshot } from './fixtures';

const courseId = 'course-1';
const ref = 'gen_img_1';
const runId = 'run-AAAAAAAAAAAAAAAA';

function scene(id: string, order: number, src: string) {
  return {
    id,
    stageId: courseId,
    title: id,
    order,
    type: 'slide',
    content: {
      type: 'slide',
      canvas: { id: `slide-${id}`, elements: [{ type: 'image', id: `el-${id}`, src }] },
    },
  };
}

/** The Runtime: the course as stored, and its media-only runs. */
const server = {
  scenes: [] as ReturnType<typeof scene>[],
  runs: [] as RunSnapshot[],
  starts: [] as Array<{ key: string | null; body: unknown }>,
  refusal: null as { status: number; code: string } | null,
};

function mediaRun(state: Partial<RunMediaView>, seq: number): RunSnapshot {
  return snapshot({
    id: runId,
    state: 'completed',
    seq,
    stageId: courseId,
    media: { [ref]: { mediaType: 'image', status: 'pending', ...state } as RunMediaView },
  });
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname;
  if (path === '/api/v1/generations/media') {
    server.starts.push({
      key: new Headers(init?.headers).get('idempotency-key'),
      body: JSON.parse(String(init?.body)),
    });
    if (server.refusal) {
      const { status, code } = server.refusal;
      return Response.json({ error: { code, message: 'refused' } }, { status });
    }
    server.runs = [mediaRun({}, 10)];
    return Response.json(
      {
        idempotencyKey: 'k',
        duplicate: false,
        resource: { type: 'generation', id: runId },
        seq: 10,
      },
      { status: 202 },
    );
  }
  if (path === '/api/v1/generations') {
    expect(url.searchParams.get('courseId')).toBe(courseId);
    return Response.json({ generations: server.runs, limits: { maxActive: 2, maxWaiting: 2 } });
  }
  if (path === `/api/v1/generations/${server.runs[0]?.id}/snapshot`) {
    return Response.json(server.runs[0]);
  }
  if (path === `/api/v1/courses/${courseId}/scenes`) {
    const ids = url.searchParams.get('ids')!.split(',');
    const scenes = server.scenes.filter(({ id }) => ids.includes(id));
    return Response.json({ scenes: scenes.map((content) => ({ id: content.id, content })) });
  }
  if (path === `/api/v1/courses/${courseId}/snapshot`) {
    return Response.json({
      id: courseId,
      name: 'Course',
      owned: true,
      seq: 1,
      scenes: server.scenes.map(({ id, order }) => ({ id, order, seq: 1 })),
    });
  }
  throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${path}`);
}

function Classroom() {
  useCourseMediaRuns({ classroomId: courseId, ready: true });
  return null;
}

let root: Root | null = null;

/** Open the course as the classroom does: its document, then what it still waits for. */
async function open(producer: object = {}): Promise<void> {
  useMediaGenerationStore.setState({ tasks: {} });
  useStageStore.setState({
    stage: { id: courseId, name: 'Course' },
    scenes: structuredClone(server.scenes),
    outlines: [
      { ...outline(1), mediaGenerations: [{ type: 'image', prompt: 'A leaf', elementId: ref }] },
    ],
    outlineProducer: null,
    outlineProducerRef: null,
    generationStatus: 'idle',
    generationComplete: true,
    courseGenerating: false,
    ...producer,
  } as never);
  offerOutstandingMediaRetries(courseId);
  root = createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(Classroom)));
  await settle();
}

async function settle(ms = 0): Promise<void> {
  await act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
}

function close(): void {
  act(() => root?.unmount());
  root = null;
}

const task = () => useMediaGenerationStore.getState().tasks[ref];
const imageOf = (id: string) => {
  const held = useStageStore.getState().scenes.find((entry) => entry.id === id);
  return (held?.content as unknown as ReturnType<typeof scene>['content']).canvas.elements[0]!.src;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', undefined);
  vi.stubGlobal('fetch', vi.fn(answer));
  setModelSettingsViewForTests({
    image: { registryId: 'seedream' },
    video: { registryId: 'seedance' },
  });
  resetCommandIds();
  noteStageGenerationOwnership(courseId, 'owner');
  server.scenes = [scene('s1', 1, ref), scene('s2', 2, 'asset-2')];
  server.runs = [];
  server.starts = [];
  server.refusal = null;
});

afterEach(() => {
  close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('media Retry of a course no run produced', () => {
  it('starts a media-only run, shows its progress, and takes the finished image', async () => {
    await open();
    expect(task()).toMatchObject({ status: 'failed' });

    await act(async () => retryMediaTask(ref));
    expect(server.starts).toEqual([
      { key: expect.any(String), body: { courseId, elementIds: [ref] } },
    ]);
    expect(task()?.status).toBe('pending');

    server.runs = [mediaRun({ status: 'generating' }, 11)];
    await settle(3_000);
    expect(task()?.status).toBe('generating');

    server.scenes[0] = scene('s1', 1, 'asset-1');
    server.runs = [mediaRun({ status: 'done', assetId: 'asset-1' }, 12)];
    await settle(3_000);
    expect(task()).toMatchObject({ status: 'done', objectUrl: 'asset-1' });
    expect(imageOf('s1')).toBe('asset-1');
    // The course was never read-only or unfinished.
    expect(useStageStore.getState()).toMatchObject({
      courseGenerating: false,
      generationStatus: 'idle',
      generationComplete: true,
    });
  });

  it('shows the run’s failure and starts again with a new key', async () => {
    await open();
    await act(async () => retryMediaTask(ref));
    const failed = { status: 'failed', errorCode: 'PROVIDER_TIMEOUT', retryable: true } as const;
    server.runs = [mediaRun(failed, 12)];
    await settle(3_000);
    expect(task()).toMatchObject({
      status: 'failed',
      errorCode: 'PROVIDER_TIMEOUT',
      retryable: true,
    });

    await act(async () => retryMediaTask(ref));
    expect(server.starts).toHaveLength(2);
    expect(server.starts[1]!.key).not.toBe(server.starts[0]!.key);

    // Another run that fails at the same place of its own is another failure.
    const again = { ...server.runs[0]!, id: 'run-CCCCCCCCCCCCCCCC' };
    again.media = { [ref]: { ...failed, seq: 12 } as RunMediaView };
    again.seq = 12;
    server.runs = [again];
    close();
    await open();
    await act(async () => retryMediaTask(ref));
    expect(server.starts[2]!.key).not.toBe(server.starts[1]!.key);
  });

  it('repeats a lost start under the same key', async () => {
    await open();
    server.refusal = { status: 503, code: 'RUNTIME_UNAVAILABLE' };
    await act(async () => retryMediaTask(ref));
    expect(task()).toMatchObject({ status: 'failed', errorCode: 'RUNTIME_UNAVAILABLE' });

    server.refusal = null;
    await act(async () => retryMediaTask(ref));
    expect(server.starts[1]!.key).toBe(server.starts[0]!.key);
    expect(task()?.status).toBe('pending');
  });

  it('says that the host refused, for a first Retry and for a later one', async () => {
    const toastError = vi.spyOn(toast, 'error');
    await open();
    server.refusal = { status: 402, code: 'NO_CREDIT' };
    await act(async () => retryMediaTask(ref));
    server.runs = [
      mediaRun({ status: 'failed', errorCode: 'PROVIDER_TIMEOUT', retryable: true }, 12),
    ];
    close();
    await open();
    await act(async () => retryMediaTask(ref));
    const sentence = getClientTranslation('generation.mediaGenerationFailed');
    expect(toastError.mock.calls).toEqual([[sentence], [sentence]]);
    expect(task()).toMatchObject({ status: 'failed', errorCode: 'NO_CREDIT' });
  });

  it('reads the scene again when another tab had the image generated', async () => {
    await open();
    server.scenes[0] = scene('s1', 1, 'asset-1');
    server.refusal = { status: 409, code: 'RUN_STATE_CONFLICT' };
    await act(async () => retryMediaTask(ref));
    await settle();
    expect(imageOf('s1')).toBe('asset-1');
  });

  it('finds the run again after a reload and follows it to the end', async () => {
    await open();
    await act(async () => retryMediaTask(ref));
    close();

    server.runs = [mediaRun({ status: 'generating' }, 11)];
    await open();
    expect(task()?.status).toBe('generating');
    expect(server.starts).toHaveLength(1);

    server.scenes[0] = scene('s1', 1, 'asset-1');
    server.runs = [mediaRun({ status: 'done', assetId: 'asset-1' }, 12)];
    await settle(3_000);
    expect(imageOf('s1')).toBe('asset-1');
  });

  it('does not bring back a scene the author deleted meanwhile', async () => {
    await open();
    await act(async () => retryMediaTask(ref));
    useStageStore.setState((state) => ({ scenes: state.scenes.filter(({ id }) => id !== 's2') }));
    server.scenes[0] = scene('s1', 1, 'asset-1');
    server.runs = [mediaRun({ status: 'done', assetId: 'asset-1' }, 12)];
    await settle(3_000);
    expect(useStageStore.getState().scenes.map(({ id }) => id)).toEqual(['s1']);
    expect(imageOf('s1')).toBe('asset-1');
  });

  it('offers Retry again for an element that was removed and then brought back', async () => {
    server.runs = [
      mediaRun({ status: 'failed', errorCode: 'MEDIA_ELEMENT_REMOVED', retryable: false }, 12),
    ];
    await open();
    expect(task()).toMatchObject({ status: 'failed', retryable: true });
  });

  it('asks for nothing on a course its reader does not own', async () => {
    noteStageGenerationOwnership(courseId, 'not-owner');
    await open();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('leaves a course a run produced to that run', async () => {
    await open({ outlineProducer: 'server-job', outlineProducerRef: 'run-BBBBBBBBBBBBBBBB' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

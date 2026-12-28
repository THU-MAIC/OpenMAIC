// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { courseIsComplete } from '@/lib/classroom/course-end';
import { viewFromSnapshot } from '@/lib/generation-run-client/reducer';
import { useRunCourse } from '@/lib/generation-run-client/use-run-course';
import { PENDING_SCENE_ID, useStageStore } from '@/lib/store/stage';
import type { Scene, Stage } from '@/lib/types/stage';

import { outline, snapshot } from './fixtures';

const reads = vi.hoisted(() => ({ fetchStageManifest: vi.fn(), fetchScenesByIds: vi.fn() }));
vi.mock('@/lib/workbench/stage-freshness', () => reads);
vi.mock('@/lib/model-settings/use-model-settings', () => ({ useModelCapabilities: () => ({}) }));
vi.mock('@/lib/workbench/shell-extensions', () => ({ useClassroomHref: () => () => '/' }));
vi.mock('@/lib/generation-run-client/use-generation-run', () => ({
  useGenerationRun: () => ({ view, status: 'live' }),
}));

const stageId = 'stage-1';
const page = (order: number) =>
  ({ id: 's' + order, order, stageId, type: 'slide', content: { type: 'slide' } }) as Scene;
const first = page(1);
const last = page(2);
let view: ReturnType<typeof viewFromSnapshot>;
let root: Root;

function Classroom() {
  useRunCourse({ classroomId: stageId, ready: true });
  return null;
}

async function show(state: 'generating' | 'completed', scenesCompleted = 1) {
  view = viewFromSnapshot(
    snapshot({ stageId, state, progress: { scenesTotal: 2, scenesCompleted } }),
  );
  await act(async () => root.render(createElement(Classroom)));
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  reads.fetchStageManifest.mockReset();
  reads.fetchScenesByIds.mockReset();
  root = createRoot(document.createElement('div'));
  useStageStore.setState({
    stage: { id: stageId } as Stage,
    outlineProducer: 'server-job',
    outlineProducerRef: snapshot().id,
    scenes: [first],
    outlines: [outline(1), outline(2)],
    generatingOutlines: [outline(2)],
    generationComplete: false,
    currentSceneId: PENDING_SCENE_ID,
  });
  reads.fetchStageManifest.mockResolvedValue({ status: 'ok', manifest: { scenes: [first] } });
  await show('generating');
});

afterEach(() => {
  act(() => root.unmount());
  useStageStore.setState(useStageStore.getInitialState(), true);
  vi.unstubAllGlobals();
});

function expectPending() {
  // Playback falls back to the last local page as soon as the course looks complete.
  const state = useStageStore.getState();
  expect(state.currentSceneId).toBe(PENDING_SCENE_ID);
  expect(
    courseIsComplete({
      generationComplete: state.generationComplete,
      generatingCount: state.generatingOutlines.length,
      sceneCount: state.scenes.length,
      outlineCount: state.outlines.length,
      agentBuilding: false,
    }),
  ).toBe(false);
}

function holdLastPage() {
  const read = Promise.withResolvers<Scene[]>();
  reads.fetchStageManifest.mockResolvedValue({ status: 'ok', manifest: { scenes: [first, last] } });
  reads.fetchScenesByIds.mockReturnValueOnce(read.promise).mockResolvedValue([first]);
  return read;
}

it('keeps the selected placeholder until the final read replaces it', async () => {
  const read = holdLastPage();
  await show('completed', 2);
  expectPending();
  await act(async () => read.resolve([first, last]));
  expect(useStageStore.getState()).toMatchObject({
    currentSceneId: last.id,
    generatingOutlines: [],
    generationComplete: true,
    scenes: [first, last],
  });
  // One initial manifest and one reconciliation, even with a progress update.
  expect(reads.fetchStageManifest).toHaveBeenCalledTimes(2);
  expect(reads.fetchScenesByIds).toHaveBeenCalledTimes(1);
});

it('keeps waiting when completion overtakes a page read already in flight', async () => {
  const read = holdLastPage();
  await show('generating', 2);
  expect(reads.fetchScenesByIds).toHaveBeenCalledWith(stageId, [last.id], expect.any(Function));
  await show('completed', 2);
  expectPending();
  await act(async () => read.resolve([last]));
  expect(useStageStore.getState().currentSceneId).toBe(last.id);
  expect(reads.fetchScenesByIds.mock.calls.map(([, ids]) => ids)).toEqual([[last.id], [first.id]]);
});

it('keeps the page selected when it arrives before completion', async () => {
  const read = holdLastPage();
  await show('generating', 2);
  await act(async () => read.resolve([last]));
  expect(useStageStore.getState().currentSceneId).toBe(last.id);
  reads.fetchScenesByIds.mockResolvedValue([first, last]);
  await show('completed', 2);
  expect(useStageStore.getState().currentSceneId).toBe(last.id);
});

it.each(['before completion', 'during the final read'])(
  'respects a real page selected %s',
  async (when) => {
    const read = holdLastPage();
    const selectFirst = () => act(() => useStageStore.setState({ currentSceneId: first.id }));
    if (when === 'before completion') selectFirst();
    await show('completed', 2);
    if (when === 'during the final read') selectFirst();
    await act(async () => read.resolve([first, last]));
    expect(useStageStore.getState()).toMatchObject({
      currentSceneId: first.id,
      scenes: [first, last],
    });
  },
);

it('retires the placeholder if the final read has no new page', async () => {
  reads.fetchScenesByIds.mockResolvedValue([first]);
  await show('completed');
  expect(useStageStore.getState()).toMatchObject({
    generatingOutlines: [],
    generationComplete: true,
  });
});

it.each(['manifest', 'scene'])(
  'recovers after repeated %s read failures without unlocking edits early',
  async (failure) => {
    vi.useFakeTimers();
    try {
      if (failure === 'manifest') {
        reads.fetchStageManifest.mockResolvedValue({ status: 'transient' });
      } else {
        reads.fetchStageManifest.mockResolvedValue({
          status: 'ok',
          manifest: { scenes: [first, last] },
        });
        reads.fetchScenesByIds.mockImplementation(
          async (_id, ids: string[], onFailure: () => void) => {
            onFailure();
            return ids.includes(first.id) ? [first] : [];
          },
        );
      }
      await show('completed', 2);
      expectPending();
      await act(async () => vi.advanceTimersByTimeAsync(15_000));
      expect(useStageStore.getState()).toMatchObject({
        generationInterrupted: true,
        courseGenerating: true,
        currentSceneId: PENDING_SCENE_ID,
      });
      // One initial manifest, then failed attempts at 0, 1, 3, 7 and 15 seconds.
      expect(reads.fetchStageManifest).toHaveBeenCalledTimes(6);
      reads.fetchStageManifest.mockResolvedValue({
        status: 'ok',
        manifest: { scenes: [first, last] },
      });
      if (failure === 'scene') {
        expect(reads.fetchScenesByIds.mock.calls.map(([, ids]) => ids)).toEqual([
          [first.id, last.id],
          [last.id],
          [last.id],
          [last.id],
          [last.id],
        ]);
      }
      reads.fetchScenesByIds
        .mockClear()
        .mockResolvedValue(failure === 'scene' ? [last] : [first, last]);
      await act(async () => vi.advanceTimersByTimeAsync(16_000));
      expect(useStageStore.getState()).toMatchObject({
        generationInterrupted: false,
        generationComplete: true,
        courseGenerating: false,
        currentSceneId: last.id,
      });
      expect(reads.fetchScenesByIds).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

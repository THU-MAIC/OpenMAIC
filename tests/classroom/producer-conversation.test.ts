// @vitest-environment jsdom

/**
 * A course an agent is still making, opened on the standalone classroom page.
 * The page has no list of conversations, so it took the course for finished:
 * the editor opened, and the last page so far was shown as the end. Only fetch
 * and the event stream are faked here.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useEditModeFreshness } from '@/lib/classroom/use-edit-mode-freshness';
import { useProducerConversation } from '@/lib/classroom/use-producer-conversation';
import { useStageStore } from '@/lib/store/stage';
import type { Scene, Stage } from '@/lib/types/stage';
import { useRunningSessions } from '@/lib/workbench/running-sessions';
import { useAgentBuildingCourse } from '@/lib/workbench/use-agent-building-course';

import {
  announceCourse,
  catchUp,
  isScenesRead,
  isSnapshotRead,
  scenesBody,
  snapshotBody,
} from '../helpers/course-notifications';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = 'f09ade2b-f871-4b7d-87d4-9e0bb46f387d';
const isSessionRead = (url: string) => url.endsWith(`/api/v1/sessions/${SESSION}/snapshot`);

const FakeEventSource = vi.hoisted(() => {
  class FakeEventSource {
    static instances: FakeEventSource[] = [];
    readonly listeners = new Map<string, ((event: { data?: string }) => void)[]>();
    constructor() {
      FakeEventSource.instances.push(this);
    }
    addEventListener(type: string, listener: (event: { data?: string }) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    removeEventListener() {}
    close() {}
  }
  return FakeEventSource;
});
vi.mock('@/lib/utils/fetch-event-source', () => ({ FetchEventSource: FakeEventSource }));

const page = (order: number) =>
  ({
    id: `scene-${order}`,
    stageId: 'stage-a',
    order,
    title: `Page ${order}`,
    type: 'slide',
    content: { type: 'slide', canvas: { elements: [] } },
  }) as unknown as Scene;

const server = { status: 'running', code: 200, pages: 1 };
let reads: string[] = [];
let root: Root | null = null;
let container: HTMLElement;
const building = () => container.textContent === 'building';

function Harness({ enabled }: { enabled: boolean }) {
  useProducerConversation({ classroomId: 'stage-a', enabled });
  useEditModeFreshness('stage-a', 'page');
  return useAgentBuildingCourse('stage-a') ? 'building' : 'finished';
}

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));

async function open(enabled = true) {
  container = document.createElement('div');
  root = createRoot(container);
  await act(async () => root!.render(createElement(Harness, { enabled })));
  const stream = FakeEventSource.instances[0];
  if (stream) await act(async () => catchUp(stream));
  await settle();
}

async function announceSession() {
  const stream = FakeEventSource.instances[0]!;
  const data = { type: 'resource_changed', resource: { type: 'session', id: SESSION } };
  await act(async () => {
    for (const listener of stream.listeners.get('resource_changed') ?? [])
      listener({ data: JSON.stringify({ ...data, resourceSeq: 2 }) });
  });
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(server, { status: 'running', code: 200, pages: 1 });
  reads = [];
  FakeEventSource.instances = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      reads.push(url);
      const scenes = Array.from({ length: server.pages }, (_, index) => page(index + 1));
      if (isSessionRead(url)) {
        return server.code === 200
          ? Response.json({ id: SESSION, status: server.status, courseId: 'stage-a' })
          : Response.json({ error: { code: 'NOT_FOUND', message: 'gone' } }, { status: 404 });
      }
      if (isSnapshotRead(url)) {
        return Response.json(
          snapshotBody({
            rev: server.pages,
            scenes: scenes.map(({ id, order }) => ({ id, order, rev: 1 })),
          }),
        );
      }
      if (isScenesRead(url)) return Response.json(scenesBody(scenes));
      return new Response('{}', { status: 404 });
    }),
  );
  useStageStore.setState({
    stage: { id: 'stage-a', name: 'Course', createdAt: 1, updatedAt: 1 } as Stage,
    scenes: [page(1)],
    currentSceneId: 'scene-1',
    mode: 'playback',
    readOnly: false,
    outlineProducer: 'server-job',
    outlineProducerRef: SESSION,
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  useStageStore.getState().clearStore();
  useStageStore.setState({ serverManifestByStage: {} });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a course an agent is making, on the standalone classroom page', () => {
  it('is being built until its conversation ends', async () => {
    await open();
    expect(building()).toBe(true);

    server.status = 'succeeded';
    await announceSession();
    expect(building()).toBe(false);
  });

  it('shows the next page when it lands, also one read after the agent ended', async () => {
    await open();
    server.pages = 2;
    await act(async () => announceCourse(FakeEventSource.instances[0]!));
    await settle();
    expect(useStageStore.getState().scenes.map(({ id }) => id)).toEqual(['scene-1', 'scene-2']);
    expect(useStageStore.getState().currentSceneId).toBe('scene-1');

    server.status = 'succeeded';
    await announceSession();
    server.pages = 3;
    await act(async () => announceCourse(FakeEventSource.instances[0]!));
    await settle();
    expect(useStageStore.getState().scenes).toHaveLength(3);
  });

  it('is finished when its conversation ended before, or was deleted', async () => {
    server.status = 'succeeded';
    await open();
    expect(building()).toBe(false);
    expect(reads.some(isSnapshotRead)).toBe(false);

    server.status = 'running';
    await announceSession();
    expect(building()).toBe(true);
    server.code = 404;
    await announceSession();
    expect(building()).toBe(false);
  });

  it('asks nothing for a visitor, or for a course a generation run makes', async () => {
    await open(false);
    expect(reads).toEqual([]);
    await act(async () => root?.unmount());

    useStageStore.setState({ outlineProducerRef: 'run-abcdefghijklmnop' });
    await open();
    expect(reads).toEqual([]);
  });

  it('leaves nothing behind when the page is left', async () => {
    await open();
    await act(async () => root?.unmount());
    root = null;
    expect(useRunningSessions.getState().ids.size).toBe(0);
  });
});

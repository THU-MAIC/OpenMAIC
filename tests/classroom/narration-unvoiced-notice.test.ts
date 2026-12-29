// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectCourseIssues, type CourseIssueScene } from '@openmaic/dsl';
import { db } from '@/lib/device-storage/database';
import { useStageStore } from '@/lib/store/stage';
import { NarrationUnvoicedNotice } from '@/components/classroom/NarrationUnvoicedNotice';
import {
  AgentFixContext,
  type AgentFixAccess,
  type AgentFixRequest,
} from '@/lib/workbench/agent-fix-handoff';
import type { Scene } from '@/lib/types/stage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({
  saved: [] as Scene[],
  narrationEnabled: true,
  failNext: false,
}));

vi.mock('@/lib/edit/fetch-course-issues', () => ({
  fetchCourseIssues: async () => {
    if (server.failNext) {
      server.failNext = false;
      throw new Error('Course issues could not be read: 503');
    }
    const ordered = [...server.saved].sort((left, right) => left.order - right.order);
    return collectCourseIssues(
      { scenes: ordered as unknown as readonly CourseIssueScene[] },
      { narrationEnabled: server.narrationEnabled },
    );
  },
}));

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (options && 'count' in options) return `${key}:${options.count}`;
      return key;
    },
  }),
}));

const slide = (id: string, order: number, actions: Scene['actions'], title = `Title ${order}`) =>
  ({
    id,
    stageId: 'course-1',
    type: 'slide',
    title,
    order,
    content: {
      type: 'slide',
      canvas: {
        id: `canvas-${id}`,
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: { backgroundColor: '#fff', themeColors: [], fontColor: '#000', fontName: 'Arial' },
        elements: [{ id: 'el-present', type: 'text' }],
      },
    },
    actions,
  }) as unknown as Scene;

const unvoicedOne = slide('scene-a', 1, [{ id: 'speech-a', type: 'speech', text: 'Hello' }]);
const unvoicedTwoWithCue = slide('scene-b', 2, [
  { id: 'speech-b', type: 'speech', text: 'World' },
  { id: 'cue-b', type: 'spotlight', elementId: 'el-gone' },
]);
const emptyPage = slide('scene-c', 3, []);

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function render(element: ReactElement, waitForDeviceCache = true) {
  container ??= document.createElement('div');
  if (!container.isConnected) document.body.appendChild(container);
  root ??= createRoot(container);
  await act(async () => {
    root?.render(element);
    if (waitForDeviceCache) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });
}

async function settle(done: () => boolean) {
  for (let attempt = 0; attempt < 40 && !done(); attempt += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }
}

const notice = () =>
  container?.querySelector<HTMLElement>('[data-testid="narration-unvoiced-notice"]');
const fixButton = () =>
  container?.querySelector<HTMLElement>('[data-testid="narration-unvoiced-fix"]');
const dismissButton = () =>
  container?.querySelector<HTMLElement>('[data-testid="narration-unvoiced-dismiss"]');

const renderNotice = (handOff: AgentFixAccess['handOff'], courseId = 'course-1') =>
  createElement(
    AgentFixContext.Provider,
    { value: { handOff } },
    createElement(NarrationUnvoicedNotice, { key: courseId, courseId }),
  );

beforeEach(() => {
  server.saved = [unvoicedOne, unvoicedTwoWithCue, emptyPage];
  server.narrationEnabled = true;
  server.failNext = false;
  useStageStore.setState({
    stage: { id: 'course-1', name: 'Course', createdAt: 1, updatedAt: 1 },
    scenes: [unvoicedOne, unvoicedTwoWithCue, emptyPage],
    currentSceneId: 'scene-a',
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  await db.audioFiles.clear();
  useStageStore.setState(useStageStore.getInitialState());
});

describe('NarrationUnvoicedNotice', () => {
  it('counts only settled speech-without-audio issues and ignores other issue kinds', async () => {
    await render(renderNotice(vi.fn()));
    await settle(() => notice() !== null);

    const banner = notice();
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('role')).toBe('status');
    expect(banner?.textContent).toContain('classroom.narrationUnvoiced:2');
  });

  it('stays hidden while device cache is unchecked and hides when legacy audio exists in IndexedDB', async () => {
    server.saved = [unvoicedOne];
    useStageStore.setState({ scenes: [unvoicedOne] });

    // Before the async server fetch and IndexedDB check settle, local-audio-unchecked items stay hidden.
    await render(renderNotice(vi.fn()), false);
    expect(notice()).toBeNull();

    await settle(() => notice() !== null);
    expect(notice()?.textContent).toContain('classroom.narrationUnvoiced:1');

    await act(async () => {
      await db.audioFiles.put({
        id: 'tts_s1_speech-a',
        stageId: 'course-1',
        text: 'Hello',
        blob: new Blob(['audio']),
        format: 'mp3',
        createdAt: Date.now(),
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await settle(() => notice() === null);
    expect(notice()).toBeNull();
  });

  it('renders nothing when TTS capability is disabled or issues fetch fails', async () => {
    server.narrationEnabled = false;
    await render(renderNotice(vi.fn()));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(notice()).toBeNull();

    await act(async () => root?.unmount());
    root = null;

    server.narrationEnabled = true;
    server.failNext = true;
    await render(renderNotice(vi.fn()));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(notice()).toBeNull();
  });

  it('hands off repair with prefill without dismissing the notice prematurely', async () => {
    const handOff = vi.fn<(request: AgentFixRequest) => void>();
    await render(renderNotice(handOff));
    await settle(() => fixButton() !== null);

    await act(async () => {
      fixButton()?.click();
    });

    expect(handOff).toHaveBeenCalledTimes(1);
    expect(handOff).toHaveBeenCalledWith({
      courseId: 'course-1',
      prefill: 'classroom.narrationUnvoicedFixPrefill',
    });
    expect(notice()).not.toBeNull();
  });

  it('omits the Fix with AI button when handOff is null', async () => {
    await render(renderNotice(null));
    await settle(() => notice() !== null);

    expect(notice()).not.toBeNull();
    expect(fixButton()).toBeNull();
  });

  it('dismisses locally, resets when course changes, and disappears automatically once audioId is saved', async () => {
    await render(renderNotice(vi.fn(), 'course-1'));
    await settle(() => dismissButton() !== null);

    await act(async () => {
      dismissButton()?.click();
    });
    expect(notice()).toBeNull();

    // Switching to another course mounts with a new key and shows its own notice.
    const otherUnvoiced = slide('scene-x', 1, [
      { id: 'speech-x', type: 'speech', text: 'Next course' },
    ]);
    server.saved = [otherUnvoiced];
    await act(async () => {
      useStageStore.setState({
        stage: { id: 'course-2', name: 'Course 2', createdAt: 2, updatedAt: 2 },
        scenes: [otherUnvoiced],
        currentSceneId: 'scene-x',
      });
    });
    await render(renderNotice(vi.fn(), 'course-2'));
    await settle(() => notice() !== null);
    expect(notice()?.textContent).toContain('classroom.narrationUnvoiced:1');

    // Saving synthesized audio onto the document clears the notice automatically.
    const otherVoiced = slide('scene-x', 1, [
      { id: 'speech-x', type: 'speech', text: 'Next course', audioId: 'audio-x' },
    ]);
    server.saved = [otherVoiced];
    await act(async () => {
      useStageStore.setState((state) => ({
        scenes: [otherVoiced],
        stageSyncRequest: state.stageSyncRequest + 1,
      }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await settle(() => notice() === null);
    expect(notice()).toBeNull();
  });

  it('is gated in PlaybackChromeRoot by ownership and build-completion guards', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'components/edit/PlaybackChromeRoot.tsx'),
      'utf8',
    );
    expect(source).toContain('<NarrationUnvoicedNotice');
    expect(source).toContain('!isPresenting');
    expect(source).toContain('isOwner');
    expect(source).toContain('!readOnly');
    expect(source).toContain('scenes.length > 0');
    expect(source).toContain('generatingOutlines.length === 0');
    expect(source).toContain('!courseGenerating');
    expect(source).toContain('!agentBuilding');
  });
});

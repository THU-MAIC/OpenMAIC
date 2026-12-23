// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { db } from '@/lib/device-storage/database';
import { observeLegacyCourseAudio } from '@/lib/device-storage/observe-legacy-speech-audio';
import { useCourseIssues } from '@/lib/edit/use-course-issues';
import { useStageStore } from '@/lib/store/stage';
import type { Scene } from '@/lib/types/stage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The server's side of the list: `GET /api/stages/[id]/issues` derived over the
// document a test says is saved.
const server = vi.hoisted(() => ({ saved: [] as unknown[] }));
vi.mock('@/lib/edit/fetch-course-issues', async () => {
  const { courseIssuesAsTheServerListsThem } = await import('../helpers/course-issues-server');
  return {
    fetchCourseIssues: async () => courseIssuesAsTheServerListsThem(server.saved as never),
  };
});

const host = document.createElement('div');
const root = createRoot(host);
const scene = (audioId?: string): Scene =>
  ({
    id: 's',
    stageId: 'c',
    type: 'slide',
    title: 'S',
    order: 1,
    content: {
      type: 'slide',
      canvas: {
        id: 'canvas',
        viewportSize: 1000,
        viewportRatio: 0.5625,
        theme: { backgroundColor: '#fff', themeColors: [], fontColor: '#000', fontName: 'Arial' },
        elements: [],
      },
    },
    actions: [{ id: 'a', type: 'speech', text: 'Hello', audioId }],
  }) as Scene;
/**
 * The course hook over the saved document: the raw issues, before the list
 * hides narration whose device cache has not answered yet.
 */
function Probe({ onRender }: { onRender?: (kinds: string[]) => void }) {
  const kinds = useCourseIssues().issues.map((i) => i.kind);
  onRender?.(kinds);
  return createElement('div', null, kinds.join(','));
}
/** Put `scenes` in the store, let their save settle, and render the probe over them. */
const show = async (scenes: Scene | Scene[], onRender?: (kinds: string[]) => void) => {
  const list = Array.isArray(scenes) ? scenes : [scenes];
  server.saved = list;
  await act(async () => {
    useStageStore.setState((state) => ({
      // The course whose saved document the list is read for.
      stage: { id: 'c', name: 'Course', createdAt: 1, updatedAt: 1 },
      scenes: list,
      stageSyncRequest: state.stageSyncRequest + 1,
    }));
    root.render(createElement(Probe, { onRender }));
    // Let the read the settled save triggers answer.
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
afterEach(async () => {
  await act(async () => root.render(null));
  await db.audioFiles.clear();
});
it('follows the saved document and live legacy audio writes/deletes', async () => {
  await show(scene());
  expect(host.textContent).toContain('speech-without-audio');
  await act(async () => {
    await db.audioFiles.put({
      id: 'tts_s1_a',
      stageId: 'other',
      text: 'Hello',
      blob: new Blob(['audio']),
      format: 'mp3',
      createdAt: Date.now(),
    });
    await settle();
  });
  expect(host.textContent).toContain('speech-without-audio');
  await act(async () => {
    await db.audioFiles.put({
      id: 'tts_s1_a',
      stageId: 'c',
      blob: new Blob(['audio']),
      format: 'mp3',
      createdAt: Date.now(),
    });
    await settle();
  });
  expect(host.textContent).toBe('');
  await act(async () => {
    await db.audioFiles.clear();
    await settle();
  });
  expect(host.textContent).toContain('speech-without-audio');
  await show(scene('allocated-audio'));
  expect(host.textContent).toBe('');
});

it.each([
  { name: 'another course, even with matching text', stageId: 'other', text: 'Hello', have: false },
  { name: 'the current course', stageId: 'c', text: 'Hello', have: true },
  { name: 'an unscoped row with different text', text: 'Other narration', have: false },
  { name: 'an unscoped row with matching text', text: ' Hello ', have: true },
  { name: 'an ambiguous row without ownership metadata', have: false },
  { name: 'a pre-allocation generated action', actionId: 'action_abcdefgh', have: true },
  { name: 'an empty action ID', stageId: 'c', actionId: '', have: false },
  { name: 'an invalidated action', stageId: 'c', audioInvalidated: true, have: false },
  {
    name: 'an action with a current audio reference',
    stageId: 'c',
    audioId: 'allocated',
    have: false,
  },
])(
  'checks legacy cache ownership for $name',
  async ({ stageId, text, actionId = 'a', audioInvalidated, audioId, have }) => {
    const s = scene();
    s.actions![0].id = actionId;
    Object.assign(s.actions![0], { audioInvalidated, audioId });
    await db.audioFiles.put({
      id: `tts_s1_${actionId}`,
      stageId,
      text,
      blob: new Blob(['audio']),
      format: 'mp3',
      createdAt: Date.now(),
    });
    const audio = await new Promise<Set<string>>((resolve, reject) => {
      const stop = observeLegacyCourseAudio(
        [s],
        (byScene) => {
          stop();
          resolve(byScene.get(s.id) ?? new Set());
        },
        () => {
          stop();
          reject(new Error('Legacy cache observation failed'));
        },
      );
    });
    expect(audio.has(actionId)).toBe(have);
  },
);

// Whether narration without audio is an issue at all is the server's decision
// (the workspace's tts slot), covered with the route in
// tests/agent-runtime/stage-issues-route.test.ts.

it('keeps cached narration clear on every render during unrelated edits and action reordering', async () => {
  const s = scene();
  s.actions!.push({ id: 'b', type: 'speech', text: 'Second line' });
  await db.audioFiles.bulkPut(
    ['a', 'b'].map((id) => ({
      id: `tts_s1_${id}`,
      stageId: 'c',
      blob: new Blob(['audio']),
      format: 'mp3',
      createdAt: Date.now(),
    })),
  );
  const renders: string[][] = [];
  const onRender = (kinds: string[]) => renders.push(kinds);
  await show(s, onRender);
  await act(async () => {
    await settle();
  });
  expect(host.textContent).toBe('');
  const edits = [
    { ...s, title: 'Renamed' },
    structuredClone(s),
    { ...s, actions: [...s.actions!].reverse() },
  ];
  for (const edited of edits) {
    renders.length = 0;
    await show(edited, onRender);
    expect(renders.length).toBeGreaterThan(0);
    expect(renders.flat()).not.toContain('speech-without-audio');
  }
  await act(async () => {
    await db.audioFiles.clear();
    await settle();
  });
  expect(host.textContent).toContain('speech-without-audio');
});

it.each([
  { name: 'course', edit: (s: Scene): Scene => ({ ...s, stageId: 'other' }) },
  { name: 'scene', edit: (s: Scene): Scene => ({ ...s, id: 'other' }) },
  { name: 'scene order', edit: (s: Scene): Scene => ({ ...s, order: 2 }) },
  {
    name: 'action',
    edit: (s: Scene): Scene => ({
      ...s,
      actions: [{ id: 'other', type: 'speech', text: 'Hello' }],
    }),
  },
  {
    name: 'text',
    unscoped: true,
    edit: (s: Scene): Scene => ({ ...s, actions: [{ id: 'a', type: 'speech', text: 'Changed' }] }),
  },
  {
    name: 'invalidation',
    edit: (s: Scene): Scene => ({
      ...s,
      actions: [{ id: 'a', type: 'speech', text: 'Hello', audioInvalidated: true }],
    }),
  },
])('does not reuse cached evidence when the $name changes', async ({ edit, unscoped }) => {
  const s = scene();
  await db.audioFiles.put({
    id: 'tts_s1_a',
    stageId: unscoped ? undefined : 'c',
    text: 'Hello',
    blob: new Blob(['audio']),
    format: 'mp3',
    createdAt: Date.now(),
  });
  await show(s);
  await act(async () => {
    await settle();
  });
  expect(host.textContent).toBe('');
  const renders: string[][] = [];
  await show(edit(s), (kinds) => renders.push(kinds));
  expect(renders[0]).toContain('speech-without-audio');
});

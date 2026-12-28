// @vitest-environment jsdom

/**
 * The workbench hides the editor's command bar, so undo/redo reach the classroom
 * pane's header through a portal, for every scene type. These tests mount the
 * real pane, chrome root, shell and course timeline; only the surface and the
 * heavy siblings around them are stubbed.
 */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commitCourseEdit } from '@/lib/edit/course-edit';
import { useCourseTimeline } from '@/lib/edit/course-timeline';
import type { SceneEditorSurface } from '@/lib/edit/scene-editor-surface';
import type { Scene, SceneType } from '@/lib/types/stage';
import { sceneEditorRegistry } from '@/lib/edit/scene-editor-registry';
import { NOOP_SURFACE } from '@/lib/edit/noop-surface';
import { useStageStore } from '@/lib/store/stage';
import { markOnboardingSeen } from '@/lib/workbench/onboarding';
import { editTourSteps } from '@/components/workbench/workspace/edit-tour-steps';

const probe = vi.hoisted(() => ({
  sceneType: 'slide' as string,
  // Stable: the shell re-publishes surface state whenever `content` changes identity.
  content: { type: 'slide' },
}));

vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/edit/SlideNavRail', () => ({ SlideNavRail: () => null }));
vi.mock('@/components/edit/EditDock/EditDock', () => ({ EditDock: () => null }));
vi.mock('@/components/stage/header-controls', () => ({ HeaderControls: () => null }));
vi.mock('@/lib/edit/preload-editor', () => ({
  preloadEditor: () => Promise.resolve(),
  isEditorPreloaded: () => true,
}));
vi.mock('@/lib/edit/noop-surface', () => ({
  NOOP_SURFACE: {
    sceneType: 'slide',
    SurfaceComponent: () => null,
    useSurfaceState: () => ({
      content: probe.content,
      selection: undefined,
      hasSelection: false,
      insertItems: [],
      floatingActions: [],
      commands: [],
    }),
  },
}));
vi.mock('@/lib/workbench/use-workbench-pro-edit', () => ({ useWorkbenchProEditing: () => {} }));
vi.mock('@/components/workbench/workspace/WorkspaceCourseTabs', () => ({
  WorkspaceCourseTabs: () => createElement('div', { 'data-testid': 'workspace-course-tabs' }),
}));
vi.mock('@/lib/workbench/session-store', () => ({
  sessionBuildsCourse: () => false,
  useWorkbenchStore: (selector: (state: { setPlaybackOn: () => void }) => unknown) =>
    selector({ setPlaybackOn: vi.fn() }),
}));
// The real surface mounts the chrome root only in edit mode, and keeps it through
// an exit fade. Keeping it mounted throughout here covers that fade: the pane's
// mode alone has to take the buttons away.
vi.mock('@/components/classroom/ClassroomSurface', async () => {
  const { EditChromeRoot } = await import('@/components/edit/EditChromeRoot');
  return {
    ClassroomSurface: () =>
      createElement(EditChromeRoot, {
        scene: { id: 'scene-1', type: probe.sceneType, title: 'Scene' } as Scene,
        isEditable: true,
      }),
  };
});

import { WorkspaceClassroomPane } from '@/components/workbench/workspace/WorkspaceClassroomPane';
import { EditChromeRoot } from '@/components/edit/EditChromeRoot';
import { TooltipProvider } from '@/components/ui/tooltip';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

function surfaceFor(sceneType: SceneType): SceneEditorSurface {
  return { ...NOOP_SURFACE, sceneType };
}

let root: Root | null = null;
type PaneProps = {
  readOnly: boolean;
  fullscreen: boolean;
  hidden: boolean;
  singlePane?: boolean;
  onRevealChat?: () => void;
  onTalkAboutCourse?: () => void;
};

async function mount(element: Parameters<Root['render']>[0]) {
  if (!root) {
    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  }
  await act(async () => root!.render(element));
}
function renderPane(next: Partial<PaneProps> = {}) {
  return mount(
    createElement(WorkspaceClassroomPane, {
      browser: {
        tabs: [{ id: 'stage-1', name: 'Course' }],
        activeCourseId: 'stage-1',
        onActivateCourse: vi.fn(),
        onCloseCourse: vi.fn(),
      },
      readOnly: false,
      fullscreen: false,
      hidden: false,
      ...next,
    }),
  );
}
const byTestId = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const undoButton = () => byTestId('workbench-undo');
const redoButton = () => byTestId('workbench-redo');
const setMode = (mode: 'learning' | 'editing') =>
  act(async () => byTestId(`workbench-mode-${mode}`)!.click());

beforeEach(() => {
  probe.sceneType = 'slide';
  useCourseTimeline.getState().clearCourse('stage-1');
  sceneEditorRegistry.register(surfaceFor('slide'));
  sceneEditorRegistry.register(surfaceFor('quiz'));
  localStorage.clear();
  useStageStore.setState({
    stage: { id: 'stage-1', name: 'Course' } as never,
    scenes: [{ id: 'scene-1', title: 'Original', content: { type: 'quiz' } }] as never,
    currentSceneId: 'scene-1',
    isOwner: true,
    readOnly: false,
    courseGenerating: false,
  });
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.replaceChildren();
  sceneEditorRegistry.unregister('slide');
  sceneEditorRegistry.unregister('quiz');
});

describe('undo and redo in the classroom pane header', () => {
  it.each(['slide', 'quiz', 'interactive', 'pbl'])(
    'sit just left of the mode group while editing a %s',
    async (type) => {
      probe.sceneType = type;
      await renderPane();
      await setMode('editing');

      const header = byTestId('workbench-editor-header')!;
      const redoControl = redoButton()!;
      expect(header.contains(undoButton())).toBe(true);
      expect(header.contains(redoControl)).toBe(true);
      // With the other editing controls between them at most: the tour's ?
      // and the course-issues button (both are optional, order may vary).
      const modeGroup = byTestId('workbench-mode-learning')!.parentElement;
      const EDIT_CONTROLS = new Set(['workspace-edit-guide', 'edit-course-issues']);
      let cursor = redoControl.parentElement!.nextElementSibling;
      while (cursor && cursor !== modeGroup) {
        const tid = cursor.getAttribute('data-testid');
        expect(EDIT_CONTROLS.has(tid ?? '')).toBe(true);
        cursor = cursor.nextElementSibling;
      }
      expect(cursor).toBe(modeGroup);
      expect(undoButton()!.getAttribute('aria-label')).toBe('edit.undo');
      expect(undoButton()!.title).toBe('edit.undo');
      expect(redoControl.getAttribute('aria-label')).toBe('edit.redo');
      expect(redoControl.title).toBe('edit.redo');
    },
  );

  it('follow the course timeline, and undo and redo it', async () => {
    const title = () => useStageStore.getState().scenes[0].title;
    await renderPane();
    await setMode('editing');
    expect(undoButton()!.disabled).toBe(true);
    expect(redoButton()!.disabled).toBe(true);

    await act(async () =>
      commitCourseEdit({}, () =>
        useStageStore.getState().updateScene('scene-1', { title: 'Renamed' }),
      ),
    );
    expect(undoButton()!.disabled).toBe(false);
    expect(redoButton()!.disabled).toBe(true);

    await act(async () => undoButton()!.click());
    expect(title()).toBe('Original');
    expect(undoButton()!.disabled).toBe(true);
    expect(redoButton()!.disabled).toBe(false);

    await act(async () => redoButton()!.click());
    expect(title()).toBe('Renamed');
    expect(undoButton()!.disabled).toBe(false);
    expect(redoButton()!.disabled).toBe(true);
  });

  it('answer the shortcuts only while editing, and leave text fields alone', async () => {
    const title = () => useStageStore.getState().scenes[0].title;
    const press = (init: KeyboardEventInit, target: EventTarget = document.body) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(event);
      return event;
    };
    await renderPane();
    await setMode('editing');
    await act(async () =>
      commitCourseEdit({}, () =>
        useStageStore.getState().updateScene('scene-1', { title: 'Renamed' }),
      ),
    );

    const input = document.body.appendChild(document.createElement('input'));
    const editor = document.body.appendChild(document.createElement('div'));
    editor.setAttribute('contenteditable', 'true');
    const inner = editor.appendChild(document.createElement('p'));
    for (const target of [input, inner]) {
      let event!: KeyboardEvent;
      await act(async () => {
        event = press({ key: 'z', metaKey: true }, target);
      });
      expect(event.defaultPrevented).toBe(false);
      expect(title()).toBe('Renamed');
    }

    let event!: KeyboardEvent;
    await act(async () => {
      event = press({ key: 'z', metaKey: true });
    });
    expect(event.defaultPrevented).toBe(true);
    expect(title()).toBe('Original');
    await act(async () => void press({ key: 'z', ctrlKey: true, shiftKey: true }));
    expect(title()).toBe('Renamed');
    await act(async () => void press({ key: 'z', ctrlKey: true }));
    expect(title()).toBe('Original');
    await act(async () => void press({ key: 'y', ctrlKey: true }));
    expect(title()).toBe('Renamed');
    // Cmd+Y is not redo on a Mac.
    await act(async () => void press({ key: 'z', metaKey: true }));
    await act(async () => void press({ key: 'y', metaKey: true }));
    expect(title()).toBe('Original');

    await setMode('learning');
    await act(async () => void press({ key: 'y', ctrlKey: true }));
    expect(title()).toBe('Original');
  });

  it('are absent in learning mode, even while the chrome root is still mounted', async () => {
    await renderPane();
    expect(undoButton()).toBeNull();
    await setMode('editing');
    expect(undoButton()).not.toBeNull();
    await setMode('learning');
    expect(undoButton()).toBeNull();
    expect(redoButton()).toBeNull();
  });

  it('stay with the editor in full screen, where editing works too', async () => {
    await renderPane();
    await setMode('editing');
    await renderPane({ fullscreen: true });
    expect(byTestId('workbench-fullscreen-header')!.contains(undoButton())).toBe(true);
    await renderPane({ fullscreen: false });
    expect(byTestId('workbench-editor-header')!.contains(undoButton())).toBe(true);
  });

  it('are absent for a read-only course and a hidden pane', async () => {
    await renderPane();
    await setMode('editing');
    await renderPane({ readOnly: true });
    expect(undoButton()).toBeNull();
    await renderPane({ readOnly: false, hidden: true });
    expect(undoButton()).toBeNull();
  });
});

describe('"Edit with AI" in the pane header', () => {
  it('comes first, before the course tabs, on the side the conversation opens from', async () => {
    const onTalkAboutCourse = vi.fn();
    await renderPane({ onTalkAboutCourse });
    const talk = byTestId('workspace-talk-about-course')!;
    expect(byTestId('workbench-editor-header')!.firstElementChild).toBe(talk);
    expect(talk.nextElementSibling).toBe(byTestId('workspace-course-tabs'));
    await act(async () => talk.click());
    expect(onTalkAboutCourse).toHaveBeenCalledTimes(1);
  });
});

describe('the Edit guide (?) in the pane header', () => {
  it('opens the Edit tour in full screen too', async () => {
    markOnboardingSeen('edit');
    await renderPane();
    await setMode('editing');
    await renderPane({ fullscreen: true });
    const guide = byTestId('workspace-edit-guide')!;
    expect(byTestId('workbench-fullscreen-header')!.contains(guide)).toBe(true);
    expect(byTestId('workspace-tour-skip')).toBeNull();
    await act(async () => guide.click());
    expect(byTestId('workspace-tour-skip')).not.toBeNull();
    // Playing, the ? steps aside like it does beside the conversation.
    expect(byTestId('workspace-edit-guide')).toBeNull();
  });

  it('leaves out the conversation step where it is not beside the course', () => {
    expect(editTourSteps(true).map((step) => step.id)).toContain('edit.chat');
    const withoutChat = editTourSteps(false);
    expect(withoutChat.map((step) => step.id)).not.toContain('edit.chat');
    expect(withoutChat).toHaveLength(6);
    // Every step left points inside the classroom pane, which both layouts keep.
    for (const step of withoutChat) {
      for (const group of step.target ?? []) {
        for (const target of group) {
          const selector = typeof target === 'string' ? target : target.selector;
          expect(selector.startsWith('[data-testid="workspace-classroom-pane"] ')).toBe(true);
        }
      }
    }
  });

  it('brings the conversation into view as the last step is entered', async () => {
    const onRevealChat = vi.fn();
    await renderPane({ onRevealChat });
    await setMode('editing');
    for (let step = 0; step < 6; step += 1) {
      await act(async () => byTestId('workspace-tour-next')!.click());
    }
    expect(byTestId('workspace-tour-done')).not.toBeNull();
    expect(onRevealChat).toHaveBeenCalledTimes(1);
    // The last step's primary button is Done, and the card still holds the
    // focus the reveal would otherwise hand to the composer: Enter finishes
    // the guide, and typing never reaches the chat behind it.
    expect(document.activeElement).toBe(byTestId('workspace-tour-done'));
  });

  it('takes the focus back when the revealed pane tries to autofocus', async () => {
    const onRevealChat = vi.fn();
    await renderPane({ onRevealChat });
    await setMode('editing');
    for (let step = 0; step < 6; step += 1) {
      await act(async () => byTestId('workspace-tour-next')!.click());
    }
    const done = byTestId('workspace-tour-done')!;
    expect(document.activeElement).toBe(done);
    // Something behind the modal card takes the focus (the composer the reveal
    // mounts): the card's focus guard puts it back on Done.
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    await act(async () => outside.focus());
    expect(document.activeElement).toBe(done);
    outside.remove();
  });

  it('ends on the step before it where the window folds the conversation to a tab', async () => {
    const onRevealChat = vi.fn();
    await renderPane({ singlePane: true, onRevealChat });
    await setMode('editing');
    for (let step = 0; step < 5; step += 1) {
      await act(async () => byTestId('workspace-tour-next')!.click());
    }
    // Six steps, not seven: the last one is the one about the chat.
    expect(byTestId('workspace-tour-done')).not.toBeNull();
    expect(document.querySelector('.ws-tour')!.getAttribute('data-step')).toBe('edit.learn');
    expect(onRevealChat).not.toHaveBeenCalled();
  });

  it('steps back from where it stands when the window shrinks the list under it', async () => {
    const onRevealChat = vi.fn();
    await renderPane({ onRevealChat });
    await setMode('editing');
    for (let step = 0; step < 6; step += 1) {
      await act(async () => byTestId('workspace-tour-next')!.click());
    }
    expect(document.querySelector('.ws-tour')!.getAttribute('data-step')).toBe('edit.chat');
    // The window narrows past the split while the last step is up: the list is
    // six steps now, and the card stands on the sixth.
    await renderPane({ singlePane: true, onRevealChat });
    expect(document.querySelector('.ws-tour-badge')!.textContent).toBe('6');
    expect(byTestId('workspace-tour-done')).not.toBeNull();
    expect(document.querySelector('.ws-tour')!.getAttribute('data-step')).toBe('edit.learn');
    // One Prev reaches the fifth step; it does not spend itself on the seventh.
    await act(async () => byTestId('workspace-tour-prev')!.click());
    expect(document.querySelector('.ws-tour')!.getAttribute('data-step')).toBe('edit.dock');
  });
});

describe('the standalone editor', () => {
  it('keeps undo and redo in its command bar', async () => {
    await mount(
      createElement(
        TooltipProvider,
        null,
        createElement(EditChromeRoot, {
          scene: { id: 'scene-1', type: 'slide', title: 'Scene' } as Scene,
          isEditable: true,
        }),
      ),
    );
    expect(undoButton()).toBeNull();
    const standaloneUndo = byTestId('edit-undo')!;
    expect(standaloneUndo.disabled).toBe(true);
    await act(async () =>
      commitCourseEdit({}, () =>
        useStageStore.getState().updateScene('scene-1', { title: 'Renamed' }),
      ),
    );
    expect(standaloneUndo.disabled).toBe(false);
    await act(async () => standaloneUndo.click());
    expect(useStageStore.getState().scenes[0].title).toBe('Original');
    expect(byTestId('edit-redo')!.disabled).toBe(false);
  });
});

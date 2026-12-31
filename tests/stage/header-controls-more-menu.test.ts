// @vitest-environment jsdom

/**
 * The course actions of a classroom header: the host's button, then the More
 * menu, which holds Export (its formats a level down), the course issues and
 * the editing guide where they are offered, and the host's entries last.
 */
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Share2 } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const issues = vi.hoisted(() => ({
  list: [] as { id: string; severity: string; sceneId: string }[],
}));

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en-US' }),
}));
vi.mock('@/lib/hooks/use-theme', () => ({
  useTheme: () => ({ theme: 'light', setTheme: vi.fn() }),
}));
vi.mock('@/lib/export/export-course', () => ({
  exportCourse: vi.fn(),
  refreshVideos: vi.fn(() => Promise.resolve()),
  resumeExports: vi.fn(),
}));
vi.mock('@/lib/edit/use-course-issues', () => ({
  useCourseIssues: (enabled = true) => ({
    issues: enabled ? issues.list : [],
    unavailable: false,
  }),
}));
vi.mock('@/components/language-switcher', () => ({ LanguageSwitcher: () => null }));
vi.mock('@/components/settings', () => ({ SettingsDialog: () => null }));
vi.mock('@/components/stage/video-export-dialog', () => ({ VideoExportDialog: () => null }));
const menuCallbacks = vi.hoisted(() => ({
  onCloseAutoFocus: undefined as ((event: Event) => void) | undefined,
}));
// The menu's structure is under test here; Radix's own opening, focus and
// positioning are exercised in the browser.
vi.mock('@/components/ui/dropdown-menu', () => {
  const div = (kind: string) =>
    function MenuPart({ children, ...props }: { children?: ReactNode; 'data-testid'?: string }) {
      return createElement(
        'div',
        { 'data-menu': kind, 'data-testid': props['data-testid'] },
        children,
      );
    };
  return {
    DropdownMenu: div('root'),
    DropdownMenuTrigger: div('trigger'),
    DropdownMenuContent: ({
      children,
      onCloseAutoFocus,
      ...props
    }: {
      children?: ReactNode;
      onCloseAutoFocus?: (event: Event) => void;
      'data-testid'?: string;
    }) => {
      menuCallbacks.onCloseAutoFocus = onCloseAutoFocus;
      return createElement(
        'div',
        { 'data-menu': 'content', 'data-testid': props['data-testid'] },
        children,
      );
    },
    DropdownMenuSub: div('sub'),
    DropdownMenuSubTrigger: div('sub-trigger'),
    DropdownMenuSubContent: div('sub-content'),
    DropdownMenuSeparator: () => createElement('hr', { 'data-menu': 'separator' }),
    DropdownMenuItem: ({
      children,
      onSelect,
      asChild,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      onSelect?: () => void;
      asChild?: boolean;
      'data-testid'?: string;
    }) =>
      asChild
        ? createElement('div', { 'data-menu': 'item', 'data-testid': testId }, children)
        : createElement(
            'button',
            { type: 'button', 'data-menu': 'item', 'data-testid': testId, onClick: onSelect },
            children,
          ),
  };
});

import { HeaderControls } from '@/components/stage/header-controls';
import { CourseIssuesProvider } from '@/components/edit/CourseIssues';
import { useStageStore } from '@/lib/store';
import {
  WorkbenchShellExtensionsProvider,
  type WorkbenchShellExtensions,
} from '@/lib/workbench/shell-extensions';

let root: Root;
let container: HTMLDivElement;
let before: ReturnType<typeof useStageStore.getState>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  before = useStageStore.getState();
  useStageStore.setState({ stage: { id: 'c1', name: 'Course' } } as never);
  issues.list = [];
  menuCallbacks.onCloseAutoFocus = undefined;
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  useStageStore.setState(before, true);
  vi.unstubAllGlobals();
});

type Props = Parameters<typeof HeaderControls>[0];
function render(
  props: Props = {},
  extensions: WorkbenchShellExtensions = {},
  { courseIssues = false }: { courseIssues?: boolean } = {},
) {
  const controls = createElement(HeaderControls, {
    showGlobalControls: false,
    showCourseActions: true,
    ...props,
  });
  act(() =>
    root.render(
      createElement(
        WorkbenchShellExtensionsProvider,
        { value: extensions },
        courseIssues ? createElement(CourseIssuesProvider, null, controls) : controls,
      ),
    ),
  );
}
const byTestId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
/** The test ids of the More menu's own entries, in order. */
const menuEntries = () =>
  [
    ...container.querySelectorAll<HTMLElement>(
      '[data-menu="content"] > [data-testid], [data-menu="content"] > [data-menu="sub"] > [data-menu="sub-trigger"], [data-menu="content"] > hr',
    ),
  ].map((node) => node.dataset.testid ?? node.dataset.menu);

describe('the More menu', () => {
  it('holds Export, its formats a level down, in place of a download button', () => {
    render();
    const more = byTestId('classroom-more')!;
    expect(more.getAttribute('aria-label')).toBe('stage.moreActions');
    expect(more.className).toContain('size-8');
    expect(byTestId('classroom-export')!.textContent).toContain('export.menu');
    const formats = container.querySelector('[data-menu="sub-content"]')!.textContent;
    for (const format of [
      'export.pptx',
      'export.resourcePack',
      'export.classroomZip',
      'export.html',
    ])
      expect(formats).toContain(format);
    expect(menuEntries()).toEqual(['classroom-export']);
  });

  it('offers the course issues where the header does, with their count', () => {
    render({}, {}, { courseIssues: true });
    expect(menuEntries()).toEqual(['classroom-export', 'course-issues-menu-item']);
    expect(byTestId('course-issues-menu-count')).toBeNull();

    issues.list = [
      { id: 'a', severity: 'warning', sceneId: 's1' },
      { id: 'b', severity: 'warning', sceneId: 's1' },
    ];
    render({}, {}, { courseIssues: true });
    expect(byTestId('course-issues-menu-count')!.textContent).toBe('2');
  });

  it('waits for the More menu close focus hook before opening the issues popover', () => {
    render({}, {}, { courseIssues: true });
    expect(document.querySelector('[data-testid="course-issues-popover"]')).toBeNull();

    // Selecting the menu item arms the popover without opening it synchronously.
    act(() => byTestId('course-issues-menu-item')!.click());
    expect(document.querySelector('[data-testid="course-issues-popover"]')).toBeNull();

    // Once the dropdown finishes closing, onCloseAutoFocus cancels focus restoration
    // and opens the popover cleanly.
    const event = new Event('focusScope.autoFocusOnUnmount', { cancelable: true });
    act(() => menuCallbacks.onCloseAutoFocus?.(event));
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector('[data-testid="course-issues-popover"]')).not.toBeNull();
  });

  it('replays the editing guide while it is given', () => {
    const onEditGuide = vi.fn();
    render({ onEditGuide });
    expect(menuEntries()).toEqual(['classroom-export', 'workspace-edit-guide']);
    act(() => byTestId('workspace-edit-guide')!.click());
    expect(onEditGuide).toHaveBeenCalledOnce();
  });

  it('comes before Learn | Edit', () => {
    render({ workbenchControls: true, mode: 'edit', canEdit: true, onToggleEditMode: vi.fn() });
    const more = byTestId('classroom-more')!;
    const learn = byTestId('workbench-mode-learning')!;
    expect(more.compareDocumentPosition(learn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('the courseActions host slot', () => {
  it('draws the host button just before More, and its entries last in the menu', () => {
    const shared = vi.fn();
    const saved = vi.fn();
    const courseActions = vi.fn((course: { id: string; name: string }) => ({
      primary: { id: 'share', label: `Share ${course.name}`, icon: Share2, onSelect: shared },
      menuItems: [{ id: 'save', label: 'Save', onSelect: saved }],
    }));
    render({ onEditGuide: vi.fn() }, { courseActions }, { courseIssues: true });
    expect(courseActions).toHaveBeenCalledWith({ id: 'c1', name: 'Course' });

    const share = byTestId('course-host-action-share')!;
    expect(share.getAttribute('aria-label')).toBe('Share Course');
    expect(share.className).toContain('size-8');
    expect(share.nextElementSibling?.contains(byTestId('classroom-more'))).toBe(true);
    act(() => share.click());
    expect(shared).toHaveBeenCalledOnce();

    expect(menuEntries()).toEqual([
      'classroom-export',
      'course-issues-menu-item',
      'workspace-edit-guide',
      'separator',
      'course-host-menu-item-save',
    ]);
    act(() => byTestId('course-host-menu-item-save')!.click());
    expect(saved).toHaveBeenCalledOnce();
  });

  it('keeps a disabled host button disabled, and adds nothing for a course it skips', () => {
    render(
      {},
      {
        courseActions: () => ({
          primary: {
            id: 'share',
            label: 'Share',
            icon: Share2,
            disabled: true,
            tooltip: 'Not yet',
          },
        }),
      },
    );
    expect((byTestId('course-host-action-share') as HTMLButtonElement).disabled).toBe(true);

    render({}, { courseActions: () => null });
    expect(byTestId('course-host-action-share')).toBeNull();
    expect(container.querySelector('[data-menu="separator"]')).toBeNull();
  });

  it('puts a labelled action first in the course actions', () => {
    render(
      { leading: createElement('button', { 'data-testid': 'talk' }, 'Edit with AI') },
      { courseActions: () => ({ primary: { id: 'share', label: 'Share', icon: Share2 } }) },
    );
    const group = byTestId('classroom-course-actions')!;
    expect(group.firstElementChild).toBe(byTestId('talk'));
    expect(group.className).toContain('gap-1');
  });
});

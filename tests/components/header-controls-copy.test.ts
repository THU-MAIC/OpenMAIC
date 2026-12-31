// @vitest-environment jsdom
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Stage } from '@/lib/types/stage';

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  videoExportEnabled: false,
  stageState: {
    stage: { id: 'stage-123', name: 'Course 101' } as unknown as Stage,
    isOwner: false,
    scenes: [] as unknown[],
    generatingOutlines: [] as unknown[],
    failedOutlines: [] as unknown[],
    courseGenerating: false,
  },
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.routerPush,
  Link: ({ to, ...props }: { to: string }) => createElement('a', { href: to, ...props }),
}));

vi.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
  },
}));

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    locale: 'en-US',
    t: (key: string) => {
      const translations: Record<string, string> = {
        'classroom.copyToMyCourses': 'Copy to my courses',
        'classroom.copyToMyCoursesDesc':
          'Duplicate this course into your library to edit it directly',
        'classroom.copying': 'Copying...',
        'classroom.copySuccess': 'Course copied to your courses',
        'classroom.copyFailed': 'Failed to copy course',
        'classroom.copyQuotaRefused': 'Storage quota exceeded',
        'classroom.copyPblV3Unsupported': 'Courses containing PBL projects cannot be copied',
        'classroom.copyRateLimited': 'Too many copy requests. Please wait a moment and try again.',
        'classroom.copyGenerating': "This course is still generating. Try again when it's ready.",
        'stage.makeOwnCourse': 'Make your own course',
        'stage.makeOwnCourseHint': 'Start your own course in the workbench',
        'stage.createNewCourse': 'Create a new course',
        'stage.createNewCourseDesc': 'Open the workbench to build a new course from scratch',
      };
      return translations[key] ?? key;
    },
  }),
}));

vi.mock('@/lib/hooks/use-theme', () => ({
  useTheme: () => ({ theme: 'light', setTheme: vi.fn() }),
}));

vi.mock('@/lib/store', () => ({
  useStageStore: (selector: (state: typeof mocks.stageState) => unknown) =>
    selector(mocks.stageState),
}));

vi.mock('@/lib/store/media-generation', () => ({
  useMediaGenerationStore: () => ({}),
}));

vi.mock('@/lib/export/export-course', () => ({
  exportCourse: vi.fn(),
  resumeExports: vi.fn(),
  refreshVideos: vi.fn(async () => []),
}));

vi.mock('@/lib/config/feature-flags', () => ({
  isVideoExportEnabled: () => mocks.videoExportEnabled,
  isWorkbenchEnabled: () => false,
}));

vi.mock('@/components/language-switcher', () => ({
  LanguageSwitcher: () => null,
}));

vi.mock('@/components/settings', () => ({
  SettingsDialog: () => null,
}));

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-dropdown': 'root' }, children),
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-dropdown': 'trigger' }, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-dropdown': 'content' }, children),
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled,
    asChild,
    'data-testid': testId,
  }: {
    children?: ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
    asChild?: boolean;
    'data-testid'?: string;
  }) =>
    asChild
      ? createElement('div', { 'data-mock-dropdown': 'item' }, children)
      : createElement(
          'button',
          {
            type: 'button',
            disabled,
            'data-testid': testId,
            onClick: () => {
              if (!disabled) onSelect?.();
            },
          },
          children,
        ),
  DropdownMenuSeparator: () => createElement('hr'),
  DropdownMenuSub: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuSubTrigger: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuSubContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
}));

import { HeaderControls } from '@/components/stage/header-controls';
import { exportCourse } from '@/lib/export/export-course';
import { useCourseExports } from '@/lib/store/course-exports';
import { useStageStore as useCourseStore } from '@/lib/store/stage';
import { useRunningSessions } from '@/lib/workbench/running-sessions';

describe('HeaderControls Copy to my courses UI', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.stageState.isOwner = false;
    mocks.stageState.stage = { id: 'stage-123', name: 'Course 101' } as unknown as Stage;
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it('folds Copy to my courses into the Make your own course dropdown when both are active', () => {
    mocks.stageState.isOwner = false;

    act(() => {
      root.render(
        createElement(HeaderControls, {
          showCourseActions: true,
          makeOwnCourseHref: '/',
          canCopyCourse: true,
        }),
      );
    });

    const trigger = container.querySelector('button[data-testid="classroom-make-own-course"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain('Make your own course');

    const copyItem = container.querySelector(
      '[data-mock-dropdown="content"] [data-testid="classroom-copy-course"]',
    );
    expect(copyItem).not.toBeNull();
    expect(copyItem?.textContent).toContain('Copy to my courses');
    expect(copyItem?.textContent).toContain(
      'Duplicate this course into your library to edit it directly',
    );

    const createLink = container.querySelector(
      '[data-mock-dropdown="content"] a[data-testid="classroom-create-new-course"]',
    );
    expect(createLink).not.toBeNull();
    expect(createLink?.getAttribute('href')).toBe('/');
    expect(createLink?.textContent).toContain('Create a new course');
    expect(createLink?.textContent).toContain(
      'Open the workbench to build a new course from scratch',
    );
  });

  it('keeps Make your own course as a plain direct Link when canCopyCourse is false', () => {
    mocks.stageState.isOwner = false;

    act(() => {
      root.render(
        createElement(HeaderControls, {
          showCourseActions: true,
          makeOwnCourseHref: '/',
          canCopyCourse: false,
        }),
      );
    });

    const directLink = container.querySelector('a[data-testid="classroom-make-own-course"]');
    expect(directLink).not.toBeNull();
    expect(directLink?.getAttribute('href')).toBe('/');
    expect(container.querySelector('[data-testid="classroom-copy-course"]')).toBeNull();
    expect(container.querySelector('[data-testid="classroom-create-new-course"]')).toBeNull();
  });

  it('keeps standalone Copy to my courses button when only canCopyCourse is true', async () => {
    mocks.stageState.isOwner = false;

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'stage-standalone-copy' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    act(() => {
      root.render(
        createElement(HeaderControls, {
          showCourseActions: true,
          canCopyCourse: true,
        }),
      );
    });

    expect(container.querySelector('[data-testid="classroom-make-own-course"]')).toBeNull();
    const button = container.querySelector(
      'button[data-testid="classroom-copy-course"]',
    ) as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.textContent).toContain('Copy to my courses');

    await act(async () => {
      button.click();
    });

    expect(fetchMock).toHaveBeenCalledWith('/api/stages/stage-123/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(mocks.routerPush).toHaveBeenCalledWith('/classroom/stage-standalone-copy');
  });

  it('exports each format of the menu in the language of the page', () => {
    mocks.stageState.scenes = [
      {
        id: 'scene',
        type: 'slide',
        title: 'Moon',
        order: 0,
        content: { type: 'slide', canvas: { elements: [] } },
        actions: [{ id: 'a', type: 'speech', text: 'Hello' }],
      },
    ];
    act(() => {
      root.render(createElement(HeaderControls, { showCourseActions: true }));
    });
    const items = container.querySelectorAll<HTMLButtonElement>(
      '[data-mock-dropdown="content"] button',
    );
    act(() => items.forEach((item) => item.click()));
    mocks.stageState.scenes = [];

    const calls = vi.mocked(exportCourse).mock.calls;
    expect(new Set(calls.map(([, { format }]) => format))).toEqual(
      new Set(['pptx', 'resource-pack', 'course-package', 'html', 'script-md', 'script-docx']),
    );
    for (const [id, body] of calls) {
      expect(id).toBe('stage-123');
      expect(body).toMatchObject({
        language: 'en-US',
        classroomUrl: expect.stringMatching(/\/classroom\/stage-123$/),
      });
    }
    expect(calls.map(([, body]) => body)).toContainEqual(
      expect.objectContaining({ format: 'pptx', placeholders: false }),
    );
  });

  it('offers subtitles without a render service, and a video only with one', () => {
    mocks.stageState.scenes = [{ id: 'scene', content: { type: 'quiz' } }];
    mocks.videoExportEnabled = true;
    const labels = () => container.textContent;
    act(() => {
      root.render(createElement(HeaderControls, { showCourseActions: true }));
    });
    expect(labels()).toContain('SubRip (.srt)');
    expect(labels()).not.toContain('export.video');
    act(() => useCourseExports.setState({ videoAvailable: true }));
    expect(labels()).toContain('export.video');
    // The service went away, with a video of this course still to be fetched.
    const video = { courseId: 'stage-123' } as never;
    act(() => useCourseExports.setState({ videoAvailable: false, videos: [video] }));
    expect(labels()).toContain('export.video');
    act(() => useCourseExports.setState({ videos: [] }));
    expect(labels()).not.toContain('export.video');
    mocks.videoExportEnabled = false;
    mocks.stageState.scenes = [];
  });

  it('does NOT render Copy to my courses button for owners', () => {
    mocks.stageState.isOwner = true;

    act(() => {
      root.render(createElement(HeaderControls, { showCourseActions: true }));
    });

    expect(container.querySelector('[data-testid="classroom-copy-course"]')).toBeNull();
  });

  it('does NOT render Copy to my courses button in edit mode', () => {
    mocks.stageState.isOwner = false;

    act(() => {
      root.render(createElement(HeaderControls, { showCourseActions: true, mode: 'edit' }));
    });

    expect(container.querySelector('[data-testid="classroom-copy-course"]')).toBeNull();
  });

  it('does NOT render Copy to my courses button when showCourseActions is false', () => {
    mocks.stageState.isOwner = false;

    act(() => {
      root.render(createElement(HeaderControls, { showCourseActions: false }));
    });

    expect(container.querySelector('[data-testid="classroom-copy-course"]')).toBeNull();
  });

  it('handles successful copy from the dropdown and navigates to the new course', async () => {
    mocks.stageState.isOwner = false;

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'stage-new-copy-999' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    act(() => {
      root.render(
        createElement(HeaderControls, {
          showCourseActions: true,
          makeOwnCourseHref: '/',
          canCopyCourse: true,
        }),
      );
    });

    const button = container.querySelector(
      '[data-testid="classroom-copy-course"]',
    ) as HTMLButtonElement;
    expect(button).not.toBeNull();

    await act(async () => {
      button.click();
    });

    expect(fetchMock).toHaveBeenCalledWith('/api/stages/stage-123/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    expect(mocks.toastSuccess).toHaveBeenCalledWith('Course copied to your courses');
    expect(mocks.routerPush).toHaveBeenCalledWith('/classroom/stage-new-copy-999');
  });

  it('handles quota refusal error and displays appropriate error toast', async () => {
    mocks.stageState.isOwner = false;

    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 507,
      json: async () => ({
        errorCode: 'ASSET_QUOTA_EXCEEDED',
        error: 'Asset storage quota exceeded.',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    act(() => {
      root.render(
        createElement(HeaderControls, {
          showCourseActions: true,
          makeOwnCourseHref: '/',
          canCopyCourse: true,
        }),
      );
    });

    const button = container.querySelector(
      '[data-testid="classroom-copy-course"]',
    ) as HTMLButtonElement;
    await act(async () => {
      button.click();
    });

    expect(mocks.toastError).toHaveBeenCalledWith('Storage quota exceeded');
    expect(mocks.routerPush).not.toHaveBeenCalled();
  });

  it('shows a localized message when copy is rate limited', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({
        errorCode: 'RATE_LIMITED',
        error: 'Too many copy requests. Please wait a moment and try again.',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    act(() => {
      root.render(
        createElement(HeaderControls, {
          showCourseActions: true,
          makeOwnCourseHref: '/',
          canCopyCourse: true,
        }),
      );
    });

    const button = container.querySelector(
      '[data-testid="classroom-copy-course"]',
    ) as HTMLButtonElement;
    await act(async () => {
      button.click();
    });

    expect(mocks.toastError).toHaveBeenCalledWith(
      'Too many copy requests. Please wait a moment and try again.',
    );
  });

  it('shows a localized message when the course is still generating', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({
        errorCode: 'COURSE_GENERATING',
        error: 'This course is still generating and cannot be copied yet.',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    act(() => {
      root.render(
        createElement(HeaderControls, {
          showCourseActions: true,
          makeOwnCourseHref: '/',
          canCopyCourse: true,
        }),
      );
    });

    const button = container.querySelector(
      '[data-testid="classroom-copy-course"]',
    ) as HTMLButtonElement;
    await act(async () => {
      button.click();
    });

    expect(mocks.toastError).toHaveBeenCalledWith(
      "This course is still generating. Try again when it's ready.",
    );
  });

  it('parses nested owner error envelopes without passing objects to toast', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({
        error: { code: 'OWNER_RETIRED', message: 'This identity was merged into an account.' },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    act(() => {
      root.render(
        createElement(HeaderControls, {
          showCourseActions: true,
          makeOwnCourseHref: '/',
          canCopyCourse: true,
        }),
      );
    });

    const button = container.querySelector(
      '[data-testid="classroom-copy-course"]',
    ) as HTMLButtonElement;
    await act(async () => {
      button.click();
    });

    expect(mocks.toastError).toHaveBeenCalledWith('This identity was merged into an account.');
  });
});

describe('HeaderControls hint on the unavailable edit control', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const onToggleEditMode = vi.fn();

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    onToggleEditMode.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    mocks.stageState.courseGenerating = false;
    useCourseStore.setState({ outlineProducerRef: null });
    useRunningSessions.setState({ ids: new Set() });
  });

  const render = (workbenchControls: boolean, canEdit = false) =>
    act(() => {
      root.render(createElement(HeaderControls, { canEdit, onToggleEditMode, workbenchControls }));
    });
  const control = (workbenchControls: boolean) =>
    container.querySelector<HTMLButtonElement>(
      workbenchControls ? '[data-testid="workbench-mode-editing"]' : '[role="switch"]',
    )!;
  const frame = (workbenchControls: boolean) =>
    control(workbenchControls).closest<HTMLElement>('[role="group"][tabindex="0"]');
  const bubble = () => document.querySelector('[role="tooltip"]')?.textContent;
  const tabTo = (element: HTMLElement) =>
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      element.focus();
    });
  const hover = (element: HTMLElement) =>
    act(async () => {
      element.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

  describe.each([true, false])('workbench: %s', (workbenchControls) => {
    it('says the course is generating while a run produces it', async () => {
      mocks.stageState.courseGenerating = true;
      render(workbenchControls);
      expect(bubble()).toBeUndefined();
      await hover(frame(workbenchControls)!);
      expect(bubble()).toBe('workspace.editingUnavailableGenerating');
    });

    it('says the course is generating while a conversation writes it', async () => {
      useCourseStore.setState({ outlineProducerRef: 'session-1' });
      useRunningSessions.setState({ ids: new Set(['session-1']) });
      render(workbenchControls);
      await hover(frame(workbenchControls)!);
      expect(bubble()).toBe('workspace.editingUnavailableGenerating');
    });

    it('points to a course page when nothing is being written', async () => {
      render(workbenchControls);
      await hover(frame(workbenchControls)!);
      expect(bubble()).toBe('stage.editDisabledHint');
    });

    it('gives the reason to the keyboard and a screen reader, at one stop', () => {
      mocks.stageState.courseGenerating = true;
      render(workbenchControls);
      const stop = frame(workbenchControls)!;
      tabTo(stop);
      expect(bubble()).toBe('workspace.editingUnavailableGenerating');
      const description = document.getElementById(stop.getAttribute('aria-describedby')!);
      expect(description?.textContent).toBe('workspace.editingUnavailableGenerating');
      expect(control(workbenchControls).disabled).toBe(true);
      // The bubble is the only one: no title of the browser's own.
      expect(stop.closest('[title]')).toBeNull();
      expect(stop.querySelector('[title]')).toBeNull();
      act(() => control(workbenchControls).click());
      expect(onToggleEditMode).not.toHaveBeenCalled();
    });

    it('drops the bubble and works once the course is done', () => {
      mocks.stageState.courseGenerating = true;
      render(workbenchControls);
      tabTo(frame(workbenchControls)!);
      mocks.stageState.courseGenerating = false;
      render(workbenchControls, true);
      expect(bubble()).toBeUndefined();
      expect(frame(workbenchControls)).toBeNull();
      act(() => control(workbenchControls).click());
      expect(onToggleEditMode).toHaveBeenCalledOnce();
    });
  });
});

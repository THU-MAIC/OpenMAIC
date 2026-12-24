// @vitest-environment jsdom
import { act, createElement, useRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import en from '@/lib/i18n/locales/en-US.json';
import type { CodePointer } from '@/lib/pbl/v3/conversation';
vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('next/dynamic', () => ({
  default: () =>
    function Editor({
      value,
      pointer,
      onPointerVisibility,
      onChange,
      readOnly,
    }: {
      value: string;
      pointer?: CodePointer | null;
      onPointerVisibility?: (pointer: CodePointer, visible: boolean) => void;
      onChange: (value: string) => void;
      readOnly: boolean;
    }) {
      return createElement('textarea', {
        'aria-label': 'source',
        'data-pointer-line': pointer?.line,
        'data-can-report': !!onPointerVisibility,
        value,
        readOnly,
        onInput: (event: { currentTarget: HTMLTextAreaElement }) =>
          onChange(event.currentTarget.value),
      });
    },
}));
vi.mock('react-resizable-panels', () => ({
  usePanelRef: () => useRef(null),
  Group: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  Panel: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  Separator: () => null,
}));
vi.mock('@/components/sandbox/project-terminal', () => ({ ProjectTerminal: () => null }));
import { LearningWorkbenchPanel } from '@/components/scene-renderers/pbl/v3/workbench-panel';
import { saveEditorDraft } from '@/components/scene-renderers/pbl/v3/use-project-drafts';
import type { LearningView } from '@/lib/pbl/v3/types';
import type { LearningWorkbench } from '@/lib/pbl/v3/workbench';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined,
  host: HTMLDivElement,
  failRead = false;
const onSave = vi.fn<Parameters<typeof LearningWorkbenchPanel>[0]['onSave']>(async () => ({
  hash: 'b'.repeat(64),
}));
const onDirtyChange = vi.fn();
let fixtureSequence = 0;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  onSave.mockClear();
  onDirtyChange.mockClear();
  failRead = false;
});
async function fixture({ conflict = false, discussion = false, canManageFiles = false } = {}) {
  vi.useFakeTimers();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      failRead && url.includes('/file?path=PLAN.md')
        ? Response.json({ error: { code: 'SANDBOX_UNAVAILABLE' } }, { status: 503 })
        : Response.json({ text: 'Saved source', hash: 'a'.repeat(64) }),
    ),
  );
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const id = `read-retry-panel-${++fixtureSequence}`;
  if (conflict)
    saveEditorDraft(id, {
      path: 'PLAN.md',
      tabs: ['PLAN.md'],
      buffers: {
        'PLAN.md': {
          saved: 'Previous version',
          text: 'Retained learner draft',
          hash: 'b'.repeat(64),
          environment: 'previous-environment',
        },
      },
    });
  const view = {
    id,
    environmentId: 'environment',
    environment: { ready: true },
    revision: 1,
    files: ['PLAN.md', 'main.py'],
    state: { status: 'running' },
    stage: discussion ? { kind: 'dialogue' } : { kind: 'check', checker: 'tests' },
    actions: discussion ? [] : ['edit'],
    busy: false,
    evaluation: null,
  } as unknown as LearningView;
  const workbench = {
    environmentId: 'environment',
    revision: 1,
    canEdit: true,
    canManageFiles,
    epoch: 3,
  } as LearningWorkbench;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const render = (revision: number, pointer?: CodePointer) =>
    act(async () =>
      root!.render(
        createElement(LearningWorkbenchPanel, {
          view: { ...view, revision },
          workbench: { ...workbench, revision },
          pointer,
          onPointerVisibility: vi.fn(),
          onFileTargetConsumed: () => {},
          pending: false,
          pendingAction: null,
          onRefresh: async () => {},
          onSave,
          onDirtyChange,
        }),
      ),
    );
  await render(1);
  return render;
}
function button(text: string) {
  const result = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === text);
  expect(result, text).toBeDefined();
  return result!;
}
async function edit(text: string) {
  const textarea = host.querySelector('textarea')!;
  await act(async () => {
    textarea.value = text;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function blockedDraft() {
  await fixture();
  await edit('Unsent plan draft');
  failRead = true;
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="pblV3.workbench.discard"]')!.click(),
  );
  expect(host.textContent).toContain('pblV3.ide.draftRetained');
}

it('keeps a rename pending until the result and retains the chosen path after a file conflict', async () => {
  await fixture({ canManageFiles: true });
  await act(async () => button('main.py').click());
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="pblV3.workbench.manageFiles"]')!.click(),
  );
  const name = host.querySelector<HTMLInputElement>('[aria-label="pblV3.workbench.newPath"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'new.py');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const pending = Promise.withResolvers<Response>();
  vi.mocked(fetch).mockReturnValueOnce(pending.promise);
  await act(async () => button('pblV3.workbench.rename').click());
  expect(button('pblV3.workbench.rename').disabled).toBe(true);
  const [url, init] = vi.mocked(fetch).mock.calls.at(-1)!;
  expect(url).toMatch(/\/api\/v1\/pbl-studies\/[^/]+\/workspace\/rename$/);
  expect(new Headers(init?.headers).get('Idempotency-Key')).toBeTruthy();
  expect(JSON.parse(String(init?.body))).toEqual({
    revision: 1,
    environmentId: 'environment',
    epoch: 3,
    path: 'main.py',
    destination: 'new.py',
    expectedHash: 'a'.repeat(64),
  });
  await act(async () =>
    pending.resolve(
      Response.json(
        {
          error: { code: 'SANDBOX_CONFLICT', reason: 'WORKSPACE_FILE_CONFLICT' },
        },
        { status: 409 },
      ),
    ),
  );
  expect(button('pblV3.workbench.rename').disabled).toBe(false);
  expect(name.value).toBe('new.py');
  expect(host.querySelector('textarea')?.value).toBe('Saved source');
  expect(onSave).not.toHaveBeenCalled();
});
it('offers a draft-preserving read retry without a discard confirmation or an automatic write while blocked', async () => {
  await blockedDraft();
  const notice = button('pblV3.ide.retryRead').closest('details')!;
  expect(notice.closest('.pbl-pane-header')).toBeTruthy();
  expect(notice.open).toBe(false);
  await act(async () => notice.querySelector('summary')!.click());
  expect(notice.open).toBe(true);
  expect(notice.querySelector('.pbl-notice-heading')?.textContent).toContain(
    'pblV3.ide.readFailed',
  );
  expect(notice.textContent).not.toContain('pblV3.ide.readOnly');
  const confirmations = vi.mocked(window.confirm).mock.calls.length;
  await act(async () => button('pblV3.ide.retryRead').click());
  expect(window.confirm).toHaveBeenCalledTimes(confirmations);
  expect(host.querySelector('textarea')!.value).toBe('Unsent plan draft');
  expect(host.querySelector('textarea')!.readOnly).toBe(true);
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  await act(async () => vi.advanceTimersByTimeAsync(750));
  expect(onSave).not.toHaveBeenCalled();
  failRead = false;
  await act(async () => button('pblV3.ide.retryRead').click());
  expect(host.querySelector('textarea')!.value).toBe('Unsent plan draft');
  expect(host.querySelector('textarea')!.readOnly).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(750));
  expect(onSave).toHaveBeenCalledWith(
    'PLAN.md',
    'Unsent plan draft',
    'a'.repeat(64),
    expect.any(Object),
  );
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  expect(en.pblV3.inputBlocked.unsaved).toContain('unsaved changes');
  expect(en.pblV3.inputBlocked.unsaved).not.toMatch(/saving|once saving/i);
});

it('explains the draft conflict once and keeps both the draft and a separate copy failure', async () => {
  await fixture({ conflict: true });
  const copy = button('pblV3.ide.copyDraft');
  const notice = copy.closest('details')!;
  const clipboard = { writeText: vi.fn().mockRejectedValue(new Error('Clipboard is unavailable')) };
  vi.spyOn(window, 'navigator', 'get').mockReturnValue(
    Object.assign(Object.create(window.navigator), { clipboard }) as Navigator,
  );
  expect(notice.textContent).toContain('pblV3.ide.draftConflict');
  expect(notice.querySelectorAll('.pbl-notice-row')).toHaveLength(1);
  expect(notice.textContent).not.toContain('pblV3.editAccess.stale');
  expect(document.getElementById(copy.getAttribute('aria-describedby')!)?.textContent).toBe(
    'pblV3.ide.recoveryConflict',
  );
  await act(async () => copy.click());
  expect(clipboard.writeText).toHaveBeenCalledWith('Retained learner draft');
  expect(notice.querySelectorAll('.pbl-notice-row')).toHaveLength(2);
  expect(notice.textContent).toContain('Clipboard is unavailable');
  expect(button('pblV3.ide.copyDraft').disabled).toBe(false);
  expect(host.querySelector('textarea')!.value).toBe('Retained learner draft');
  expect(onSave).not.toHaveBeenCalled();
});

it('keeps an independent stage restriction alongside the conflict', async () => {
  await fixture({ conflict: true, discussion: true });
  const notice = button('pblV3.ide.copyDraft').closest('details')!;
  expect(notice.querySelectorAll('.pbl-notice-row')).toHaveLength(2);
  expect(notice.textContent).toContain('pblV3.ide.recoveryConflict');
  expect(notice.textContent).toContain('pblV3.editAccess.discussion');
  expect(notice.textContent).not.toContain('pblV3.editAccess.stale');
  expect(host.querySelector('textarea')!.readOnly).toBe(true);
});
it('shows saving for a healthy dirty file during the debounce while another file retains a blocked draft', async () => {
  await blockedDraft();
  await act(async () => button('main.py').click());
  expect(host.textContent).not.toContain('pblV3.ide.saved');
  expect(host.textContent).not.toContain('pblV3.ide.draftRetained');
  await edit('Healthy edit');
  expect(host.textContent).toContain('pblV3.ide.saving');
  expect(host.textContent).not.toContain('pblV3.ide.draftRetained');
  expect(onSave).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(749));
  expect(host.textContent).toContain('pblV3.ide.saving');
  expect(onSave).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(onSave).toHaveBeenCalledTimes(1);
  expect(onSave.mock.calls[0]?.[0]).toBe('main.py');
  expect(host.textContent).toContain('pblV3.ide.saved');
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
});

it('shows the active file save confirmation for 2.4 seconds while a background write is pending', async () => {
  await fixture();
  const background = Promise.withResolvers<{ hash: string }>();
  onSave.mockResolvedValueOnce({ hash: 'b'.repeat(64) }).mockReturnValueOnce(background.promise);
  await edit('Background plan');
  await act(async () => button('main.py').click());
  await edit('Active code');
  await act(async () => vi.advanceTimersByTimeAsync(750));
  expect(onSave.mock.calls.map(([path]) => path)).toEqual(['main.py', 'PLAN.md']);
  expect(host.textContent).toContain('pblV3.ide.saved');
  await act(async () => vi.advanceTimersByTimeAsync(2399));
  expect(host.textContent).toContain('pblV3.ide.saved');
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(host.textContent).not.toContain('pblV3.ide.saved');
  await act(async () => background.resolve({ hash: 'c'.repeat(64) }));
  expect(host.textContent).not.toContain('pblV3.ide.saved');
});

it('a healthy tab retains a visible retry action while another file pauses the save queue', async () => {
  await fixture();
  onSave.mockRejectedValueOnce(new Error('Plan acknowledgement lost'));
  await edit('Uncertain plan');
  await act(async () => vi.advanceTimersByTimeAsync(750));
  expect(onSave).toHaveBeenCalledTimes(1);
  await act(async () => button('main.py').click());
  await edit('Healthy code');
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  expect(onSave).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('pblV3.ide.saveFailed');
  expect(button('pblV3.ide.saveFailed').disabled).toBe(false);
  await act(async () => button('pblV3.ide.saveFailed').click());
  expect(onSave.mock.calls.map((call) => call.slice(0, 2))).toEqual([
    ['PLAN.md', 'Uncertain plan'],
    ['main.py', 'Healthy code'],
  ]);
  await act(async () => button('PLAN.md ●').click());
  expect(host.textContent).toContain('pblV3.ide.saveFailed');
});

it('clears the paused queue indicator on a clean healthy tab without authorizing another file', async () => {
  await fixture();
  onSave.mockRejectedValueOnce(new Error('Plan acknowledgement lost'));
  await edit('Uncertain plan');
  await act(async () => vi.advanceTimersByTimeAsync(750));
  const request = onSave.mock.calls[0]![3];
  await act(async () => button('main.py').click());
  expect(host.textContent).toContain('pblV3.ide.saveFailed');
  await act(async () => button('pblV3.ide.saveFailed').click());
  expect(onSave).toHaveBeenCalledTimes(1);
  expect(host.textContent).not.toContain('pblV3.ide.saved');
  expect(host.textContent).not.toContain('pblV3.ide.saveFailed');
  await act(async () => button('PLAN.md ●').click());
  expect(host.textContent).toContain('pblV3.ide.saveFailed');
  await act(async () => button('pblV3.ide.saveFailed').click());
  expect(onSave).toHaveBeenCalledTimes(2);
  expect(onSave.mock.calls[1]![3]).toBe(request);
  expect(host.textContent).not.toContain('pblV3.ide.saveFailed');
});

it('loads the updated file after discarding a draft without showing a save confirmation', async () => {
  await fixture();
  await edit('Unsent plan draft');
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({ text: 'Updated by the tutor', hash: 'c'.repeat(64) }),
  );
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="pblV3.workbench.discard"]')!.click(),
  );
  expect(window.confirm).toHaveBeenCalledTimes(1);
  expect(host.querySelector('textarea')!.value).toBe('Updated by the tutor');
  await act(async () => vi.advanceTimersByTimeAsync(750));
  expect(onSave).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain('pblV3.ide.saved');
});

it('keeps a displayed code cue through revalidation but waits to hand off to a new cue', async () => {
  const render = await fixture();
  const pointer = { path: 'PLAN.md', line: 1, pointer: 'spotlight' } as const;
  const source = () => host.querySelector('textarea')!;
  await render(1, pointer);
  expect(source().dataset.pointerLine).toBe('1');
  const pending = Promise.withResolvers<Response>();
  vi.mocked(fetch).mockReturnValueOnce(pending.promise);
  await render(2, pointer);
  expect(source().dataset.pointerLine).toBe('1');
  expect(source().dataset.canReport).toBe('false');
  expect(source().readOnly).toBe(true);
  const next = { ...pointer, line: 2 };
  await render(2, next);
  expect(source().dataset.pointerLine).toBeUndefined();
  await act(async () =>
    pending.resolve(Response.json({ text: 'Saved source', hash: 'a'.repeat(64) })),
  );
  expect(source().dataset.pointerLine).toBe('2');
  expect(source().dataset.canReport).toBe('true');
  failRead = true;
  await render(3, next);
  expect(source().dataset.pointerLine).toBeUndefined();
});

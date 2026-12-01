// @vitest-environment jsdom
/**
 * Both workbench composers hold a message while an attachment would not go
 * with it -- an upload that failed or is still running -- and say why, the
 * same way; a file still being parsed does not hold it. Pasting takes files of
 * any type, and the draft survives adding and removing them.
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COMPOSER_INPUT, composerText, setComposerText } from './_composer-driver';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ locale: 'en-US', t: (key: string) => key }),
}));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError, warning: vi.fn() } }));
vi.mock('@/lib/workbench/agent-skills', () => ({
  useAgentSkills: () => ({ skills: [], loading: false, error: null, reload: async () => {} }),
  invalidateAgentSkills: async () => {},
}));
vi.mock('@/components/workbench/chat/chat-timeline', () => ({ ChatTimeline: () => null }));
vi.mock('@/components/workbench/chat/autoscroll', () => ({
  useWorkbenchAutoscroll: () => ({
    scrollRef: { current: null },
    contentRef: { current: null },
    isNearBottom: true,
    scrollToBottom: async () => {},
  }),
}));

import { ProLaunchPanel } from '@/components/workbench/ProLaunchPanel';
import { WorkbenchChat } from '@/components/workbench/WorkbenchChat';
import {
  WorkbenchCourseNavigationProvider,
  WorkbenchDraftConversationProvider,
} from '@/lib/workbench/panel-context';
import { useWorkbenchStore } from '@/lib/workbench/session-store';

Element.prototype.scrollIntoView ??= function scrollIntoView() {};

type Mode = 'launch' | 'follow';

/** How the next material upload answers. */
let uploadAnswer: () => Promise<Response>;
let sends: string[] = [];
let dispose: (() => Promise<void>) | undefined;

const staged = (id: string, name: string, mime: string) =>
  Response.json(
    { materialId: id, originalName: name, bytes: 3, mime, extraction: { status: 'done' } },
    { status: 201 },
  );

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // Uploads report progress through XMLHttpRequest when the page has it.
  vi.stubGlobal('XMLHttpRequest', undefined);
  URL.createObjectURL = vi.fn(() => 'blob:local-preview');
  URL.revokeObjectURL = vi.fn();
  sends = [];
  toastError.mockClear();
  uploadAnswer = async () => Response.json({ error: 'down' }, { status: 500 });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/agent/runtime') return Response.json({ enabled: true });
      if (url === '/api/materials?scope=library' && init?.method === 'POST') return uploadAnswer();
      if (url === '/api/agent/sessions' || url.endsWith('/messages')) {
        sends.push(url);
        return Response.json({
          id: 'ses-new',
          stageId: 'stage-1',
          status: 'succeeded',
          elementRefsAccepted: true,
          courseRefsAccepted: true,
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
  useWorkbenchStore.getState().detach();
});

afterEach(async () => {
  await dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
});

async function mount(mode: Mode): Promise<HTMLElement> {
  if (mode === 'follow') {
    useWorkbenchStore.getState().attach('ses-follow', 'stage-1');
    useWorkbenchStore.setState({ replaying: false, status: 'succeeded' });
  }
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const navigation = {
    activeCourseId: null,
    courseOptions: [],
    openCourse: () => {},
    lookupCourse: () => null,
  };
  const composer =
    mode === 'launch'
      ? createElement(ProLaunchPanel, { onSessionCreated: () => {} })
      : createElement(
          WorkbenchCourseNavigationProvider,
          { navigation } as never,
          createElement(
            WorkbenchDraftConversationProvider,
            { draft: null } as never,
            createElement(WorkbenchChat, { hosted: true }),
          ),
        );
  await act(async () => root.render(composer as never));
  // The materials gate answers asynchronously; the attach button shows once it has.
  await until(() => expect(container.querySelector('[data-testid$="attach"]')).not.toBeNull());
  dispose = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return container;
}

const input = (container: HTMLElement) => container.querySelector<HTMLElement>(COMPOSER_INPUT)!;
const sendButton = (container: HTMLElement, mode: Mode) =>
  container.querySelector<HTMLButtonElement>(
    `[data-testid="${mode === 'launch' ? 'pro-launch-start' : 'workbench-send'}"]`,
  )!;

/** Flush React until `check` holds (no fixed waits: a busy machine only takes longer). */
const until = (check: () => void) =>
  vi.waitFor(
    async () => {
      await act(async () => {});
      check();
    },
    { timeout: 5000 },
  );

const query = (container: HTMLElement, testId: string) =>
  container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

/** A paste of files, as the editor receives it. */
async function paste(container: HTMLElement, files: File[]) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      files,
      items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
      types: ['Files'],
      getData: () => '',
    },
  });
  await act(async () => {
    container.querySelector('[contenteditable="true"]')!.dispatchEvent(event);
  });
}

describe.each(['launch', 'follow'] as const)('the %s composer', (mode) => {
  it('takes a pasted file of any type and keeps the draft as it was', async () => {
    uploadAnswer = async () => staged('mat_deck', 'review.pptx', 'application/vnd.ms-powerpoint');
    const container = await mount(mode);
    await act(async () => setComposerText(input(container), 'use this deck'));
    await paste(container, [new File(['x'], 'review.pptx', { type: '' })]);

    await until(() =>
      expect(container.querySelectorAll('[data-testid="workbench-attachment"]')).toHaveLength(1),
    );
    const card = query(container, 'workbench-attachment')!;
    expect(card.textContent).toContain('review');
    expect(card.textContent).toContain('.pptx');
    expect(composerText(input(container))).toBe('use this deck');
  });

  it('holds the send for a failed upload, says why, and sends once it is removed', async () => {
    const container = await mount(mode);
    await act(async () => setComposerText(input(container), 'explain this'));
    await paste(container, [new File(['png'], '', { type: 'image/png' })]);

    await until(() =>
      expect(query(container, 'workbench-attachment')?.textContent).toContain(
        'workbench.material.uploadFailedShort',
      ),
    );
    expect(query(container, 'workbench-attachment-failure')).toBeNull();
    // Retry belongs to the card, and the failure is still read out.
    expect(
      query(container, 'workbench-attachment')?.contains(
        query(container, 'workbench-attachment-retry'),
      ),
    ).toBe(true);
    expect(query(container, 'workbench-attachment-retry')).not.toBeNull();
    expect(toastError).not.toHaveBeenCalled();
    await until(() =>
      expect(container.querySelector('.cab [aria-live]')?.textContent).toContain(
        'workbench.material.uploadFailedShort',
      ),
    );

    const send = sendButton(container, mode);
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(send.disabled).toBe(false);
    await act(async () => send.click());
    const notes = query(container, 'workbench-attachment-notes')!;
    await until(() => expect(notes.getAttribute('data-nudge')).toBe('true'));
    await until(() =>
      expect(container.querySelector('.cab [aria-live]')?.textContent).toContain(
        'workbench.material.blockedFailed',
      ),
    );
    expect(sends).toEqual([]);
    expect(send.getAttribute('aria-describedby')).toBe(notes.id);

    await act(async () => query(container, 'workbench-attachment-remove')!.click());
    await until(() => expect(query(container, 'workbench-attachment')).toBeNull());
    expect(composerText(input(container))).toBe('explain this');
    await act(async () => sendButton(container, mode).click());
    await until(() => expect(sends).toHaveLength(1));
  });

  it('retries an upload directly on its card without losing the draft', async () => {
    const container = await mount(mode);
    await act(async () => setComposerText(input(container), 'keep this draft'));
    await paste(container, [new File(['pdf'], 'retry.pdf', { type: 'application/pdf' })]);
    await until(() =>
      expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe('failed'),
    );
    uploadAnswer = async () => staged('mat_retry', 'retry.pdf', 'application/pdf');
    await act(async () => query(container, 'workbench-attachment-retry')!.click());
    await until(() =>
      expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe('ready'),
    );
    expect(query(container, 'workbench-attachment-retry')).toBeNull();
    expect(query(container, 'workbench-attachment-failure')).toBeNull();
    expect(composerText(input(container))).toBe('keep this draft');
  });

  it('keeps parse failure on the card and allows sending', async () => {
    uploadAnswer = async () =>
      Response.json(
        {
          materialId: 'mat_parse',
          originalName: 'parse.pdf',
          bytes: 3,
          mime: 'application/pdf',
          extraction: { status: 'failed' },
        },
        { status: 201 },
      );
    const container = await mount(mode);
    await act(async () => setComposerText(input(container), 'explain this'));
    await paste(container, [new File(['pdf'], 'parse.pdf', { type: 'application/pdf' })]);
    await until(() =>
      expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe('failed'),
    );
    expect(query(container, 'workbench-attachment-retry')).not.toBeNull();
    expect(query(container, 'workbench-attachment-failure')).toBeNull();
    expect(query(container, 'workbench-attachment-notes')?.hidden).toBe(true);
    expect(sendButton(container, mode).getAttribute('aria-disabled')).toBeNull();
    await act(async () => sendButton(container, mode).click());
    await until(() => expect(sends).toHaveLength(1));
  });

  it('holds the send while an upload runs, and a removed upload never comes back', async () => {
    let release: ((response: Response) => void) | undefined;
    uploadAnswer = () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      });
    const container = await mount(mode);
    await act(async () => setComposerText(input(container), 'wait for it'));
    await paste(container, [new File(['pdf'], 'notes.pdf', { type: 'application/pdf' })]);

    await until(() => expect(query(container, 'workbench-attachment-wait')).not.toBeNull());
    await until(() => expect(release).toBeDefined());
    await act(async () => sendButton(container, mode).click());
    await until(() =>
      expect(query(container, 'workbench-attachment-notes')?.getAttribute('data-nudge')).toBe(
        'true',
      ),
    );
    expect(sends).toEqual([]);

    await act(async () => query(container, 'workbench-attachment-remove')!.click());
    await act(async () => release!(staged('mat_late', 'notes.pdf', 'application/pdf')));
    await act(async () => {});
    expect(query(container, 'workbench-attachment')).toBeNull();
    expect(sendButton(container, mode).getAttribute('aria-disabled')).toBeNull();
  });

  it("frees a pasted image's local preview when the card is removed", async () => {
    uploadAnswer = () => new Promise<Response>(() => undefined);
    const container = await mount(mode);
    await paste(container, [new File(['png'], '', { type: 'image/png' })]);
    await until(() => expect(query(container, 'workbench-attachment-preview')).not.toBeNull());
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    await act(async () => query(container, 'workbench-attachment-remove')!.click());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local-preview');
  });
});

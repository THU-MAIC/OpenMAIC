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
  useI18n: () => ({
    locale: 'en-US',
    t: (key: string) => {
      if (key === 'hostErrors:FILE_NOT_ACCEPTED') return 'Choose another file.';
      return key.startsWith('hostErrors:') ? '' : key;
    },
  }),
}));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError, warning: vi.fn() } }));
const upload = vi.hoisted(() => vi.fn());
vi.mock('@/lib/owner-notifications-client', () => ({
  watchOwnerNotifications: (listen: { onCaughtUp: () => void }) => {
    queueMicrotask(listen.onCaughtUp);
    return { close() {} };
  },
}));
vi.mock('@/lib/workbench/material-upload', () => ({ uploadMaterialFile: upload }));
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
import { refusedUpload, storedMaterial } from './_material-upload';
import { sessionReceipt } from '../helpers/session-command-answers';

Element.prototype.scrollIntoView ??= function scrollIntoView() {};

type Mode = 'launch' | 'follow';

const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

let sends: string[] = [];
let dispose: (() => Promise<void>) | undefined;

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
  URL.createObjectURL = vi.fn(() => 'blob:local-preview');
  URL.revokeObjectURL = vi.fn();
  sends = [];
  toastError.mockClear();
  upload.mockReset().mockImplementation(() => refusedUpload(500));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/agent/runtime') return Response.json({ enabled: true });
      if (url === '/api/v1/generation-options') {
        return Response.json({ materials: { maxDocumentBytes: MAX_DOCUMENT_BYTES } });
      }
      if (url === '/api/v1/sessions' || url.endsWith('/send')) {
        sends.push(url);
        return sessionReceipt('ses-new');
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

/** A failed card's popover (portalled to the page), opened as a click or Enter would. */
async function openFailure(container: HTMLElement) {
  const trigger = query(container, 'workbench-attachment')!.querySelector<HTMLElement>(
    '.cab-main',
  )!;
  // Enter on the focused card: a click with no pointer (detail 0).
  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await until(() => expect(query(document.body, 'workbench-attachment-reason')).not.toBeNull());
  return query(document.body, 'workbench-attachment-reason')!;
}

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
    upload.mockResolvedValue(
      storedMaterial('mat_deck', 'review.pptx', { mimeType: 'application/vnd.ms-powerpoint' }),
    );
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
      expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe('failed'),
    );
    // The card names its state; the reason is its description and its popover's line.
    const card = query(container, 'workbench-attachment-preview')!;
    expect(card.getAttribute('aria-label')).toContain('workbench.material.uploadFailedShort');
    expect(document.getElementById(card.getAttribute('aria-describedby')!)?.textContent).toBe(
      'workbench.material.uploadInterrupted',
    );
    expect(query(container, 'workbench-attachment-failure')).toBeNull();
    // Retry is not on the card: it is in the card's popover, with the reason.
    expect(query(document.body, 'workbench-attachment-retry')).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
    await until(() =>
      expect(container.querySelector('.cab [aria-live]')?.textContent).toContain(
        'workbench.material.uploadInterrupted',
      ),
    );
    const reason = await openFailure(container);
    expect(reason.textContent).toContain('workbench.material.uploadInterrupted');
    expect(reason.querySelector('[data-testid="workbench-attachment-retry"]')).not.toBeNull();
    // Escape, where the keyboard is: Enter on the card took it into the popover.
    await until(() => expect(reason.contains(document.activeElement)).toBe(true));
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await until(() => expect(query(document.body, 'workbench-attachment-reason')).toBeNull());

    const send = sendButton(container, mode);
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(send.disabled).toBe(false);
    await act(async () => send.click());
    expect(query(container, 'workbench-attachment-notes')?.hidden).toBe(true);
    expect(send.title).toBe('workbench.material.blockedFailed');
    expect(send.getAttribute('aria-label')).toContain(send.title);
    expect(sends).toEqual([]);

    await act(async () => query(container, 'workbench-attachment-remove')!.click());
    await until(() => expect(query(container, 'workbench-attachment')).toBeNull());
    expect(composerText(input(container))).toBe('explain this');
    await act(async () => sendButton(container, mode).click());
    await until(() => expect(sends).toHaveLength(1));
  });

  it("enlarges a failed image from its card's popover", async () => {
    const container = await mount(mode);
    await paste(container, [new File(['png'], 'board.png', { type: 'image/png' })]);
    await until(() =>
      expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe('failed'),
    );
    const reason = await openFailure(container);
    const view = reason.querySelector<HTMLButtonElement>(
      '[data-testid="workbench-attachment-reason-preview"]',
    )!;
    expect(view.getAttribute('aria-label')).toBe('workbench.material.preview');
    // Retry comes first, so Enter on the card still lands on it.
    expect(reason.querySelector('button')?.getAttribute('data-testid')).toBe(
      'workbench-attachment-retry',
    );
    await act(async () => view.click());
    await until(() =>
      expect(document.body.querySelector('[data-testid="workbench-image-preview"]')).not.toBeNull(),
    );
    expect(query(document.body, 'workbench-attachment-reason')).toBeNull();
  });

  it('enlarges a failed image on a second pointer click while its popover is open', async () => {
    const container = await mount(mode);
    await paste(container, [new File(['png'], 'board.png', { type: 'image/png' })]);
    await until(() =>
      expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe('failed'),
    );
    await openFailure(container);
    const trigger = query(container, 'workbench-attachment')!.querySelector<HTMLElement>(
      '.cab-main',
    )!;
    // A pointer press and click (detail 1), unlike Enter, with the popover already open.
    await act(async () => {
      trigger.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      trigger.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
      );
    });
    await until(() =>
      expect(document.body.querySelector('[data-testid="workbench-image-preview"]')).not.toBeNull(),
    );
    expect(query(document.body, 'workbench-attachment-reason')).toBeNull();
  });

  it("retries an upload from its card's popover without losing the draft", async () => {
    const container = await mount(mode);
    await act(async () => setComposerText(input(container), 'keep this draft'));
    await paste(container, [new File(['pdf'], 'retry.pdf', { type: 'application/pdf' })]);
    await until(() =>
      expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe('failed'),
    );
    upload.mockResolvedValue(storedMaterial('mat_retry', 'retry.pdf'));
    const reason = await openFailure(container);
    await act(async () =>
      reason.querySelector<HTMLElement>('[data-testid="workbench-attachment-retry"]')!.click(),
    );
    await until(() =>
      expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe('ready'),
    );
    expect(query(document.body, 'workbench-attachment-retry')).toBeNull();
    expect(query(document.body, 'workbench-attachment-reason')).toBeNull();
    // The keyboard stays on the card: its × takes the focus the popover had.
    await until(() =>
      expect(document.activeElement).toBe(query(container, 'workbench-attachment-remove')),
    );
    expect(query(container, 'workbench-attachment-failure')).toBeNull();
    expect(composerText(input(container))).toBe('keep this draft');
  });

  it('says a refusal too long for one line in brief, keeping the full reason for screen readers', async () => {
    const huge = new File(['pdf'], 'huge.pdf', { type: 'application/pdf' });
    Object.defineProperty(huge, 'size', { value: MAX_DOCUMENT_BYTES + 1 });
    // jsdom has no layout: the full sentence overflows its line, the brief form fits.
    const line = (el: HTMLElement) => el.classList.contains('cab-pop-msg');
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      get(this: HTMLElement) {
        if (!line(this)) return 0;
        return this.dataset.fit ? 150 : 400;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return line(this) ? 200 : 0;
      },
    });
    try {
      const container = await mount(mode);
      await paste(container, [huge]);
      await until(() =>
        expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe(
          'failed',
        ),
      );
      const reason = await openFailure(container);
      const msg = reason.querySelector<HTMLElement>('.cab-pop-msg')!;
      expect(msg.dataset.fit).toBe('brief');
      expect(msg.querySelector('.cab-pop-brief')?.textContent).toBe(
        'workbench.material.briefTooLargeWithLimit',
      );
      expect(msg.querySelector('.cab-pop-brief')?.getAttribute('aria-hidden')).toBe('true');
      // The full reason is still in the popover (visually hidden) and on the card.
      expect(msg.querySelector('.cab-pop-full')?.textContent).toBe(
        'workbench.material.fileTooLargeWithLimit',
      );
      const card = query(container, 'workbench-attachment')!.querySelector<HTMLElement>(
        '[aria-describedby]',
      )!;
      expect(document.getElementById(card.getAttribute('aria-describedby')!)?.textContent).toBe(
        'workbench.material.fileTooLargeWithLimit',
      );
      // A refusal cannot be retried.
      expect(reason.querySelector('[data-testid="workbench-attachment-retry"]')).toBeNull();
    } finally {
      delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
      delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    }
  });

  it('goes compact before it would wrap when even the brief wording is too wide', async () => {
    const huge = new File(['pdf'], 'huge.pdf', { type: 'application/pdf' });
    Object.defineProperty(huge, 'size', { value: MAX_DOCUMENT_BYTES + 1 });
    // Full and brief both overflow; the compact level fits.
    const line = (el: HTMLElement) => el.classList.contains('cab-pop-msg');
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      get(this: HTMLElement) {
        if (!line(this)) return 0;
        return this.dataset.fit === 'tight' ? 150 : 400;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return line(this) ? 200 : 0;
      },
    });
    try {
      const container = await mount(mode);
      await paste(container, [huge]);
      await until(() =>
        expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe(
          'failed',
        ),
      );
      const reason = await openFailure(container);
      // The level is on the popover too, which is what the compact styles key on.
      expect(reason.dataset.fit).toBe('tight');
      expect(reason.querySelector<HTMLElement>('.cab-pop-msg')!.dataset.fit).toBe('tight');
      expect(reason.querySelector('.cab-pop-brief')?.textContent).toBe(
        'workbench.material.briefTooLargeWithLimit',
      );
      expect(reason.querySelector('.cab-pop-full')?.textContent).toBe(
        'workbench.material.fileTooLargeWithLimit',
      );
    } finally {
      delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
      delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    }
  });

  it('keeps parse failure on the card and allows sending', async () => {
    upload.mockResolvedValue(storedMaterial('mat_parse', 'parse.pdf', { processing: 'failed' }));
    const container = await mount(mode);
    await act(async () => setComposerText(input(container), 'explain this'));
    await paste(container, [new File(['pdf'], 'parse.pdf', { type: 'application/pdf' })]);
    await until(() =>
      expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe(
        'parse-failed',
      ),
    );
    const reason = await openFailure(container);
    expect(reason.getAttribute('data-tone')).toBe('warn');
    expect(reason.textContent).toContain('workbench.material.parseFailedSendable');
    expect(reason.querySelector('[data-testid="workbench-attachment-retry"]')).not.toBeNull();
    expect(query(container, 'workbench-attachment-failure')).toBeNull();
    expect(query(container, 'workbench-attachment-notes')?.hidden).toBe(true);
    expect(sendButton(container, mode).getAttribute('aria-disabled')).toBeNull();
    await act(async () => sendButton(container, mode).click());
    await until(() => expect(sends).toHaveLength(1));
  });

  it('does not offer to send a damaged or protected file, and says to upload another copy', async () => {
    const stored = storedMaterial('mat_damaged', 'notes.pdf', { processing: 'running' });
    upload.mockResolvedValue(stored);
    const others = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      String(url).endsWith('/materials/mat_damaged/snapshot')
        ? Response.json({
            ...stored,
            processing: 'failed',
            failure: { message: 'Damaged', reasonCode: 'file_unreadable' },
          })
        : others(url, init),
    );
    const container = await mount(mode);
    await paste(container, [new File(['pdf'], 'notes.pdf', { type: 'application/pdf' })]);
    await until(() =>
      expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe(
        'parse-failed',
      ),
    );
    const reason = await openFailure(container);
    expect(reason.querySelector('.cab-pop-full')?.textContent).toBe(
      'workspace.knowledgeBase.failure.file_unreadable.description',
    );
    expect(reason.querySelector('.cab-pop-brief')?.textContent).toBe(
      'workspace.knowledgeBase.failure.file_unreadable.label',
    );
  });

  it.each([
    ['FILE_NOT_ACCEPTED', 'Choose another file.'],
    ['OTHER', 'workspace.knowledgeBase.failure.refused.description'],
  ])('holds the send for a file the host refused with %s', async (errorCode, sentence) => {
    const stored = storedMaterial('mat_refused', 'notes.pdf', { processing: 'running' });
    upload.mockResolvedValue(stored);
    const others = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      String(url).endsWith('/materials/mat_refused/snapshot')
        ? Response.json({
            ...stored,
            processing: 'failed',
            failure: { message: 'Said by the host', reasonCode: 'refused', errorCode },
          })
        : others(url, init),
    );
    const container = await mount(mode);
    await act(async () => setComposerText(input(container), 'explain this'));
    await paste(container, [new File(['pdf'], 'notes.pdf', { type: 'application/pdf' })]);
    await until(() =>
      expect(query(container, 'workbench-attachment')?.getAttribute('data-status')).toBe('failed'),
    );
    const reason = await openFailure(container);
    expect(reason.textContent).toContain(sentence);
    expect(query(container, 'workbench-attachment')?.textContent).toContain(
      'workspace.knowledgeBase.failure.refused.label',
    );
    expect(document.body.textContent).not.toContain('Said by the host');
    expect(reason.querySelector('[data-testid="workbench-attachment-retry"]')).toBeNull();
    expect(sendButton(container, mode).getAttribute('aria-disabled')).toBe('true');
    await act(async () => sendButton(container, mode).click());
    expect(sends).toEqual([]);
  });

  it('holds the send while an upload runs, and a removed upload never comes back', async () => {
    let release: ((stored: ReturnType<typeof storedMaterial>) => void) | undefined;
    upload.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const container = await mount(mode);
    await act(async () => setComposerText(input(container), 'wait for it'));
    await paste(container, [new File(['pdf'], 'notes.pdf', { type: 'application/pdf' })]);

    await until(() => expect(release).toBeDefined());
    const send = sendButton(container, mode);
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(send.title).toBe('workbench.material.blockedUploading');
    expect(send.getAttribute('aria-label')).toContain(send.title);
    expect(query(container, 'workbench-attachment-notes')?.hidden).toBe(true);
    await act(async () => send.click());
    expect(sends).toEqual([]);

    await act(async () => query(container, 'workbench-attachment-remove')!.click());
    await act(async () => release!(storedMaterial('mat_late', 'notes.pdf')));
    await act(async () => {});
    expect(query(container, 'workbench-attachment')).toBeNull();
    expect(sendButton(container, mode).getAttribute('aria-disabled')).toBeNull();
  });

  it("frees a pasted image's local preview when the card is removed", async () => {
    upload.mockReturnValue(new Promise(() => undefined));
    const container = await mount(mode);
    await paste(container, [new File(['png'], '', { type: 'image/png' })]);
    await until(() => expect(query(container, 'workbench-attachment-preview')).not.toBeNull());
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    await act(async () => query(container, 'workbench-attachment-remove')!.click());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local-preview');
  });
});

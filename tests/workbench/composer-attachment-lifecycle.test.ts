// @vitest-environment jsdom
/**
 * The attachment area's moving parts that a click-through cannot show: the
 * drop highlight across child elements (one removed mid-drag included), the
 * local previews released on every way a card leaves, and where focus goes
 * in the image preview.
 */
import { act, createElement, StrictMode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ locale: 'en-US', t: (key: string) => key }),
}));
const library = vi.hoisted(() => ({ changed: (_id: string): void => undefined }));
vi.mock('@/lib/owner-notifications-client', () => ({
  watchOwnerNotifications: (listen: {
    onCaughtUp: () => void;
    onChange: (resource: object) => void;
  }) => {
    queueMicrotask(listen.onCaughtUp);
    library.changed = (id) => listen.onChange({ type: 'material', id });
    return { live: () => true, close: () => undefined };
  },
}));
const upload = vi.hoisted(() => vi.fn());
vi.mock('@/lib/workbench/material-upload', () => ({ uploadMaterialFile: upload }));

import { useComposerFileDrop } from '@/components/workbench/composer-attachments';
import {
  useComposerMaterials,
  type ComposerMaterials,
} from '@/components/workbench/compose-extras';
import { refusedUpload, storedMaterial } from './_material-upload';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';
import { ImagePreviewDialog } from '@/components/workbench/image-preview-dialog';

let root: Root | undefined;
let container: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.body.appendChild(document.createElement('div'));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function render(element: Parameters<Root['render']>[0]) {
  root ??= createRoot(container);
  await act(async () => root!.render(element));
}

const until = (check: () => void) =>
  vi.waitFor(
    async () => {
      await act(async () => {});
      check();
    },
    { timeout: 5000 },
  );

describe('the drop highlight', () => {
  const dropped = vi.fn();

  function Target() {
    const drop = useComposerFileDrop({ enabled: true, onFiles: dropped });
    const [showChild, setShowChild] = useState(true);
    return createElement(
      'div',
      {
        'data-testid': 'root',
        'data-dragging': String(drop.dragging),
        'data-count': String(drop.fileCount),
        ...drop.handlers,
      },
      showChild
        ? createElement('span', { 'data-testid': 'child', onClick: () => setShowChild(false) })
        : null,
      createElement('i', { 'data-testid': 'other' }),
    );
  }

  const files = [new File(['x'], 'a.pdf', { type: 'application/pdf' })];
  const fire = async (type: string, testId: string) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: { types: ['Files'], files, items: [], dropEffect: 'none' },
    });
    await act(async () => {
      container.querySelector(`[data-testid="${testId}"]`)!.dispatchEvent(event);
    });
  };
  const dragging = () =>
    container.querySelector('[data-testid="root"]')!.getAttribute('data-dragging');

  it('stays on while the pointer crosses into a child, and goes when the files leave', async () => {
    await render(createElement(Target));
    await fire('dragenter', 'root');
    await fire('dragenter', 'child');
    await fire('dragleave', 'root');
    expect(dragging()).toBe('true');
    await fire('dragleave', 'child');
    expect(dragging()).toBe('false');
  });

  it('does not stick when the child under the pointer is removed mid-drag', async () => {
    await render(createElement(Target));
    await fire('dragenter', 'root');
    await fire('dragenter', 'child');
    await fire('dragleave', 'root');
    // The child leaves the document without a dragleave of its own.
    await act(async () =>
      (container.querySelector('[data-testid="child"]') as HTMLElement).click(),
    );
    await fire('dragenter', 'other');
    await fire('dragover', 'other');
    await fire('dragleave', 'other');
    expect(dragging()).toBe('false');
  });

  it('counts the files over it for the drop slot, only while lit', async () => {
    await render(createElement(Target));
    const count = () => container.querySelector('[data-testid="root"]')!.getAttribute('data-count');
    expect(count()).toBe('null');
    const event = new Event('dragenter', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: {
        types: ['Files'],
        files: [],
        items: [{ kind: 'file' }, { kind: 'file' }, { kind: 'string' }],
        dropEffect: 'none',
      },
    });
    await act(async () => {
      container.querySelector('[data-testid="root"]')!.dispatchEvent(event);
    });
    expect(count()).toBe('2');
    await fire('dragleave', 'root');
    expect(count()).toBe('null');
  });

  it('goes when the drag is cancelled, and a drop hands the files over', async () => {
    await render(createElement(Target));
    await fire('dragenter', 'root');
    // Escape: the browser fires dragleave at the element under the pointer.
    await fire('dragleave', 'root');
    expect(dragging()).toBe('false');
    await fire('dragenter', 'root');
    await fire('drop', 'root');
    expect(dragging()).toBe('false');
    expect(dropped).toHaveBeenCalledWith(files);
  });
});

describe('local previews', () => {
  let urls = 0;
  let processing = '';

  beforeEach(() => {
    urls = 0;
    processing = 'running';
    URL.createObjectURL = vi.fn(() => `blob:preview-${++urls}`);
    URL.revokeObjectURL = vi.fn();
    upload.mockReset();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/agent/runtime') return Response.json({ enabled: true });
        if (url === '/api/v1/materials/photo/snapshot') return Response.json({ processing });
        return new Response('not found', { status: 404 });
      }),
    );
  });

  async function mountHook() {
    const sink: { current: ComposerMaterials | null } = { current: null };
    const record = (materials: ComposerMaterials) => {
      sink.current = materials;
    };
    function Harness({ owner }: { owner: object | null }) {
      record(useComposerMaterials([], owner));
      return null;
    }
    const show = (owner: object | null) =>
      render(createElement(StrictMode, null, createElement(Harness, { owner })));
    await show(null);
    await until(() => expect(sink.current?.enabled).toBe(true));
    return Object.assign(sink, { show });
  }
  const image = () => new File(['png'], 'shot.png', { type: 'image/png' });

  it('follows hidden drafts and keeps previews and notices with their owner', async () => {
    const sink = await mountHook();
    const a = {};
    const b = {};
    await sink.show(a);
    upload.mockResolvedValue(
      storedMaterial('photo', 'shot.png', { mimeType: 'image/png', processing: 'running' }),
    );
    await act(async () => sink.current!.addFiles([image()]));
    await until(() => expect(sink.current!.materials[0]?.extractionStatus).toBe('running'));
    await act(async () => sink.current!.addFiles(Array(100).fill(image())));
    expect(sink.current!.notice?.kind).toBe('cap');
    await sink.show(b);
    expect(sink.current!.attachments).toEqual([]);
    expect(sink.current!.notice).toBeNull();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    processing = 'done';
    await act(async () => library.changed('photo'));
    expect(sink.current!.attachments).toEqual([]);
    await sink.show(a);
    expect(sink.current!.extraction.photo.status).toBe('done');
    expect(sink.current!.attachments[0].previewUrl).toBe('blob:preview-1');
    expect(sink.current!.notice?.kind).toBe('cap');
    await act(async () => sink.current!.startOver());
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:preview-1');
  });

  it('settles a late failure in its own draft and releases hidden previews on unmount', async () => {
    const sink = await mountHook();
    const a = {};
    await sink.show(a);
    let refuse!: (error: Error) => void;
    upload.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          refuse = reject;
        }),
    );
    await act(async () => sink.current!.addFiles([image()]));
    await sink.show(null);
    await act(async () => refuse(new RuntimeApiError(400, 'REFUSED', 'refused')));
    expect(sink.current!.attachments).toEqual([]);
    await sink.show(a);
    expect(sink.current!.attachments[0].status).toBe('failed');
    await sink.show(null);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    await act(async () => root!.unmount());
    root = undefined;
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:preview-1');
  });

  it('releases it once the message carrying it is sent', async () => {
    upload.mockResolvedValue(storedMaterial('mat_a', 'shot.png', { mimeType: 'image/png' }));
    const sink = await mountHook();
    await act(async () => sink.current!.addFiles([image()]));
    await until(() => expect(sink.current!.materials).toHaveLength(1));
    // Still shown on the staged card until the send.
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    await act(async () => sink.current!.removeSent(sink.current!.materials));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview-1');
  });

  it('releases a failed card on clear, and an uploading one on startOver', async () => {
    upload.mockImplementation(() => refusedUpload(500));
    const sink = await mountHook();
    await act(async () => sink.current!.addFiles([image()]));
    await until(() => expect(sink.current!.attachments[0]?.status).toBe('failed'));
    await act(async () => sink.current!.clear());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview-1');

    upload.mockReturnValue(new Promise(() => undefined));
    await act(async () => sink.current!.addFiles([image()]));
    await act(async () => sink.current!.startOver());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview-2');
  });

  it('releases what is still held when the composer goes away', async () => {
    upload.mockReturnValue(new Promise(() => undefined));
    const sink = await mountHook();
    await act(async () => sink.current!.addFiles([image()]));
    await act(async () => root!.unmount());
    root = undefined;
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview-1');
  });
});

describe('removing an upload on its way', () => {
  it('cancels that upload and no other', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ enabled: true })),
    );
    const signals = new Map<string, AbortSignal>();
    upload.mockReset().mockImplementation(
      ({ name }: File, { signal }: { signal: AbortSignal }) =>
        new Promise((resolve, reject) => {
          signals.set(name, signal);
          if (name === 'first.pdf') resolve(storedMaterial('mat_first', name));
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    const sink: { current: ComposerMaterials | null } = { current: null };
    const record = (materials: ComposerMaterials) => {
      sink.current = materials;
    };
    function Harness() {
      record(useComposerMaterials());
      return null;
    }
    await render(createElement(Harness));
    await until(() => expect(sink.current?.enabled).toBe(true));
    const pdf = (name: string) => new File(['pdf'], name, { type: 'application/pdf' });
    // The uploads of a page run beside each other once a first one succeeded.
    await act(async () =>
      sink.current!.addFiles([pdf('first.pdf'), pdf('gone.pdf'), pdf('kept.pdf')]),
    );
    await until(() => expect(signals.size).toBe(3));

    const gone = sink.current!.attachments.find((entry) => entry.name === 'gone.pdf')!;
    await act(async () => sink.current!.removeAttachment(gone.id));
    expect(signals.get('gone.pdf')!.aborted).toBe(true);
    expect(signals.get('kept.pdf')!.aborted).toBe(false);
    expect(sink.current!.attachments.map((entry) => [entry.name, entry.status])).toEqual([
      ['first.pdf', 'staged'],
      ['kept.pdf', 'uploading'],
    ]);
  });
});

describe('the image preview', () => {
  const items = [
    { key: 'a', src: 'blob:a', name: 'a.png' },
    { key: 'b', src: 'blob:b', name: 'b.png' },
  ];

  function Host({ withOpener = true }: { withOpener?: boolean }) {
    const [open, setOpen] = useState<string | null>(null);
    const [opener, setOpener] = useState(withOpener);
    return createElement(
      'div',
      null,
      opener
        ? createElement('button', { 'data-testid': 'opener', onClick: () => setOpen('a') }, 'open')
        : null,
      createElement('input', { 'data-testid': 'fallback' }),
      createElement(
        'button',
        { 'data-testid': 'drop-opener', onClick: () => setOpener(false) },
        'drop',
      ),
      createElement(ImagePreviewDialog, {
        items,
        openKey: open,
        onOpenKeyChange: setOpen,
        returnFocus: () =>
          (document.querySelector('[data-testid="fallback"]') as HTMLElement).focus(),
      }),
    );
  }

  const button = (label: string) =>
    document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

  it('keeps focus on the button that switched the image, and returns it to the opener on close', async () => {
    await render(createElement(Host));
    const opener = container.querySelector<HTMLButtonElement>('[data-testid="opener"]')!;
    opener.focus();
    await act(async () => opener.click());
    await until(() => expect(button('workbench.material.nextImage')).not.toBeNull());

    const next = button('workbench.material.nextImage');
    next.focus();
    await act(async () => next.click());
    expect(document.querySelector('.cab-lb-stage img')?.getAttribute('src')).toBe('blob:b');
    expect(document.activeElement).toBe(next);

    await act(async () => button('workbench.material.closePreview').click());
    await until(() =>
      expect(document.querySelector('[data-testid="workbench-image-preview"]')).toBeNull(),
    );
    // Radix hands focus back on the next tick.
    await until(() => expect(document.activeElement).toBe(opener));
  });
});

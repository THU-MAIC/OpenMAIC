import { describe, expect, it } from 'vitest';

import {
  composerDragFileCount,
  composerFilesFromClipboard,
  composerFilesFromDrop,
  composerTransferHasFiles,
} from '@/lib/workbench/composer-file-transfer';

const file = (name: string, type: string) => new File(['x'], name, { type });

function item(entry: File | null, opts: { kind?: string; directory?: boolean } = {}) {
  return {
    kind: opts.kind ?? 'file',
    type: entry?.type ?? '',
    getAsFile: () => entry,
    webkitGetAsEntry: () => ({ isDirectory: !!opts.directory }),
  };
}

describe('paste: files from the clipboard', () => {
  it('takes a screenshot, naming it since the clipboard gives it none', () => {
    const shot = file('', 'image/png');
    const [pasted] = composerFilesFromClipboard({ files: [shot], items: [item(shot)] }, 1700);
    expect(pasted.name).toBe('pasted-image-1700.png');
    expect(pasted.type).toBe('image/png');
  });

  it('takes files of any type copied in the file manager, names kept', () => {
    const pdf = file('lecture.pdf', 'application/pdf');
    const pptx = file(
      'review.pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    );
    const pasted = composerFilesFromClipboard({
      files: [pdf, pptx],
      items: [item(pdf), item(pptx)],
    });
    expect(pasted.map((entry) => entry.name)).toEqual(['lecture.pdf', 'review.pptx']);
  });

  it('falls back to `files` when the items list none', () => {
    const pdf = file('notes.pdf', 'application/pdf');
    expect(composerFilesFromClipboard({ files: [pdf], items: [] })).toEqual([pdf]);
  });

  it('leaves a text paste alone', () => {
    const text = { kind: 'string', type: 'text/plain', getAsFile: () => null };
    expect(composerFilesFromClipboard({ files: [], items: [text] })).toEqual([]);
  });
});

describe('drop: files from a drag', () => {
  it('takes every dropped file, whatever its type, in order', () => {
    const files = [
      file('a.pdf', 'application/pdf'),
      file('b.pptx', ''),
      file('c.png', 'image/png'),
      file('d.zip', 'application/zip'),
    ];
    expect(composerFilesFromDrop({ files, items: files.map((entry) => item(entry)) })).toEqual(
      files,
    );
  });

  it('skips a dropped folder', () => {
    const pdf = file('a.pdf', 'application/pdf');
    const folder = file('slides', '');
    expect(
      composerFilesFromDrop({
        files: [pdf, folder],
        items: [item(pdf), item(folder, { directory: true })],
      }),
    ).toEqual([pdf]);
  });

  it('knows a drag carries files from its types alone (dragenter/dragover)', () => {
    expect(composerTransferHasFiles({ files: [], types: ['Files'] })).toBe(true);
    expect(composerTransferHasFiles({ files: [], types: ['text/plain'] })).toBe(false);
  });

  it('counts the files a drag carries for the drop slot, 0 when the browser does not say', () => {
    const pdf = file('a.pdf', 'application/pdf');
    const items = [item(pdf), item(pdf), item(null, { kind: 'string' })];
    expect(composerDragFileCount({ files: [], items })).toBe(2);
    expect(composerDragFileCount({ files: [], types: ['Files'] })).toBe(0);
  });
});

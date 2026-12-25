import { describe, expect, it } from 'vitest';

import {
  attachmentImageSrc,
  attachmentRoom,
  attachmentSendBlock,
  isRetryableUploadFailure,
  retryingEntry,
  visibleAttachments,
  withUploadFailed,
  withUploadProgress,
  withUploadStaged,
  type ComposerAttachment,
  type UploadingAttachment,
} from '@/lib/workbench/composer-attachments';
import { MAX_COMPOSER_MATERIALS } from '@/lib/workbench/material-upload-scheduling';
import type { WorkbenchMaterial } from '@/lib/workbench/session-store';

const uploading = (id: string, extra: Partial<UploadingAttachment> = {}): UploadingAttachment => ({
  id,
  status: 'uploading',
  name: `${id}.pdf`,
  mime: 'application/pdf',
  size: 10,
  file: new File(['x'], `${id}.pdf`),
  progress: 0,
  ...extra,
});

const material = (id: string, extra: Partial<WorkbenchMaterial> = {}): WorkbenchMaterial => ({
  materialId: `mat_${id}`,
  name: `${id}.pdf`,
  bytes: 10,
  mimeType: 'application/pdf',
  ...extra,
});

const ids = (list: readonly ComposerAttachment[]) =>
  list.map((entry) => `${entry.id}:${entry.status}`);

describe('attachment order', () => {
  it('keeps the order things were added in, whichever upload finishes first', () => {
    let list: readonly ComposerAttachment[] = [uploading('a'), uploading('b'), uploading('c')];
    list = withUploadStaged(list, 'c', material('c'));
    list = withUploadFailed(list, 'a', { reason: 'Upload failed', retryable: true });
    list = withUploadStaged(list, 'b', material('b'));
    expect(ids(list)).toEqual(['a:failed', 'b:staged', 'c:staged']);
  });

  it('carries the local preview from the upload to the staged entry', () => {
    const list = withUploadStaged(
      [uploading('shot', { mime: 'image/png', previewUrl: 'blob:shot' })],
      'shot',
      material('shot', { mimeType: 'image/png' }),
    );
    expect(list[0]).toMatchObject({ status: 'staged', previewUrl: 'blob:shot' });
    expect(attachmentImageSrc(list[0])).toBe('blob:shot');
  });

  it('shows a library image through its original when there is no local copy', () => {
    const [entry] = withUploadStaged(
      [uploading('lib', { mime: 'image/png' })],
      'lib',
      material('lib', { mimeType: 'image/png' }),
    );
    expect(attachmentImageSrc(entry)).toBe('/api/v1/materials/mat_lib/content');
  });
});

describe('removing an upload while it runs', () => {
  it('drops a late answer instead of bringing the card back', () => {
    const list: readonly ComposerAttachment[] = [uploading('a')];
    const removed = list.filter((entry) => entry.id !== 'a');
    expect(withUploadStaged(removed, 'a', material('a'))).toBe(removed);
    expect(withUploadFailed(removed, 'a', { reason: 'x', retryable: true })).toBe(removed);
    expect(withUploadProgress(removed, 'a', 0.5)).toBe(removed);
  });

  it('frees the slot at once: the cap counts the cards that are there', () => {
    const full = Array.from({ length: MAX_COMPOSER_MATERIALS }, (_, index) =>
      uploading(`f${index}`),
    );
    expect(attachmentRoom(full)).toBe(0);
    expect(attachmentRoom(full.slice(1))).toBe(1);
  });

  it('counts a failed card against the cap until it is removed', () => {
    const list = withUploadFailed([uploading('a')], 'a', { reason: 'x', retryable: true });
    expect(attachmentRoom(list)).toBe(MAX_COMPOSER_MATERIALS - 1);
  });

  it('retries a failed upload in place, as uploading again from zero', () => {
    const list = withUploadFailed([uploading('a', { progress: 0.6 })], 'a', {
      reason: 'Upload failed',
      retryable: true,
    });
    expect(retryingEntry(list, 'a')).toMatchObject({ id: 'a', status: 'uploading', progress: 0 });
  });
});

describe('failure kinds', () => {
  it('offers a retry for a network or server failure, only removal for a refusal', () => {
    expect(isRetryableUploadFailure(undefined)).toBe(true);
    expect(isRetryableUploadFailure(500)).toBe(true);
    expect(isRetryableUploadFailure(503)).toBe(true);
    for (const status of [413, 415, 429, 507]) expect(isRetryableUploadFailure(status)).toBe(false);
  });

  it('will not retry a failure that sending again cannot fix', () => {
    const list = withUploadFailed([uploading('big')], 'big', {
      reason: 'File too large',
      retryable: false,
    });
    expect(retryingEntry(list, 'big')).toBeUndefined();
  });
});

describe('what holds a send', () => {
  it('holds it for a failed upload first, then for one still running', () => {
    const failed = withUploadFailed([uploading('a'), uploading('b')], 'a', {
      reason: 'x',
      retryable: true,
    });
    expect(attachmentSendBlock(failed)).toEqual({ kind: 'failed', count: 1 });
    expect(attachmentSendBlock([uploading('a'), uploading('b')])).toEqual({
      kind: 'uploading',
      count: 2,
    });
  });

  it('does not hold it for a file still being parsed or transcribed', () => {
    const list = withUploadStaged(
      [uploading('a')],
      'a',
      material('a', { extractionStatus: 'running' }),
    );
    expect(attachmentSendBlock(list)).toBeNull();
    expect(attachmentSendBlock([])).toBeNull();
    // One the host refused cannot go with a message.
    expect(attachmentSendBlock(list, { mat_a: { reasonCode: 'refused', errorCode: 'X' } })).toEqual(
      {
        kind: 'refused',
        errorCode: 'X',
      },
    );
  });
});

describe('which cards show', () => {
  it('hides only a staged material the draft names inline', () => {
    const list = [
      uploading('up'),
      ...withUploadStaged([uploading('named')], 'named', material('named')),
      ...withUploadStaged([uploading('plain')], 'plain', material('plain')),
    ];
    const shown = visibleAttachments(list, (materialId) => materialId === 'mat_named');
    expect(shown.map((entry) => entry.id)).toEqual(['up', 'plain']);
  });
});

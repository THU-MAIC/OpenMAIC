import { describe, expect, it, vi } from 'vitest';

import {
  canAcceptMaterialFiles,
  createMaterialUploadIdentityGate,
  scheduleMaterialUploadBatch,
  uploadFirstSuccessfulThenParallel,
} from '@/lib/workbench/material-upload-scheduling';

describe('composer material upload scheduling', () => {
  it('waits for the first successful upload before starting the remaining batch', async () => {
    let releaseFirst!: (success: boolean) => void;
    const first = new Promise<boolean>((resolve) => {
      releaseFirst = resolve;
    });
    const upload = vi.fn((item: number) => (item === 1 ? first : Promise.resolve(true)));

    const pending = uploadFirstSuccessfulThenParallel([1, 2, 3], upload);
    expect(upload).toHaveBeenCalledTimes(1);
    releaseFirst(true);
    await pending;
    expect(upload.mock.calls.map(([item]) => item)).toEqual([1, 2, 3]);
  });

  it('keeps failed leading uploads serial until one establishes the owner cookie', async () => {
    let releaseSecond!: (success: boolean) => void;
    const second = new Promise<boolean>((resolve) => {
      releaseSecond = resolve;
    });
    const upload = vi.fn((item: number) => {
      if (item === 1) return Promise.resolve(false);
      if (item === 2) return second;
      return Promise.resolve(true);
    });

    const pending = uploadFirstSuccessfulThenParallel([1, 2, 3], upload);
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    releaseSecond(true);
    await pending;
    expect(upload.mock.calls.map(([item]) => item)).toEqual([1, 2, 3]);
  });

  it('rejects selections that would exceed the 20-material composer cap', () => {
    expect(canAcceptMaterialFiles(19, 1)).toBe(true);
    expect(canAcceptMaterialFiles(19, 2)).toBe(false);
  });

  it('serializes batches until identity is established, then parallelizes later batches', async () => {
    const gate = createMaterialUploadIdentityGate();
    let releaseFirst!: (success: boolean) => void;
    const first = new Promise<boolean>((resolve) => {
      releaseFirst = resolve;
    });
    const upload = vi.fn((item: number) => (item === 1 ? first : Promise.resolve(true)));

    const firstBatch = scheduleMaterialUploadBatch(gate, [1, 2], upload);
    const secondBatch = scheduleMaterialUploadBatch(gate, [3, 4], upload);
    await vi.waitFor(() => expect(upload.mock.calls.map(([item]) => item)).toEqual([1]));

    releaseFirst(true);
    await Promise.all([firstBatch, secondBatch]);
    expect(gate.identityEstablished).toBe(true);
    expect(upload.mock.calls.map(([item]) => item)).toEqual([1, 2, 3, 4]);

    const thirdBatch = scheduleMaterialUploadBatch(gate, [5, 6], upload);
    expect(upload.mock.calls.slice(-2).map(([item]) => item)).toEqual([5, 6]);
    await thirdBatch;
  });
});

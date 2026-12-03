import { describe, expect, it } from 'vitest';
import type { ManifestScene } from '@/lib/export/classroom-zip-types';
import { importedSceneOrders } from '@/lib/import/use-import-classroom';

function scenes(orders: Array<number | undefined>): ManifestScene[] {
  return orders.map((order, index) => ({ title: `Page ${index}`, order }) as ManifestScene);
}

describe('importedSceneOrders', () => {
  it('numbers a package whose orders start at 0 from 1', () => {
    expect(importedSceneOrders(scenes([0, 1, 2]))).toEqual([1, 2, 3]);
  });

  it('keeps a package already numbered from 1', () => {
    expect(importedSceneOrders(scenes([1, 2, 3]))).toEqual([1, 2, 3]);
  });

  it('keeps the relative order of unsorted, sparse or missing orders', () => {
    expect(importedSceneOrders(scenes([5, 2, 9]))).toEqual([2, 1, 3]);
    expect(importedSceneOrders(scenes([undefined, undefined]))).toEqual([1, 2]);
  });
});

import { DSL_VERSION } from '@openmaic/dsl';
import { describe, expect, test, vi } from 'vitest';

import { accessDocument, migrateDocumentForVerification } from '@/lib/document-store/migration';
import type { AppDocument } from '@/lib/document-store/persistence-types';

const course = (over: Partial<AppDocument> = {}): AppDocument => ({
  dslVersion: DSL_VERSION,
  stage: { id: 'stage-1', name: 'Course', createdAt: 100, updatedAt: 200 },
  scenes: [],
  ...over,
});

const reading = (document: AppDocument | null) => ({
  store: { loadDocument: vi.fn(async () => document) },
});

test('keeps the opaque outline out of the format migration', () => {
  const outline = { outlines: [], generationComplete: true, createdAt: 100, updatedAt: 200 };
  const document = course({ outline });
  const migrateDsl = vi.fn((value: unknown) => value);

  const migrated = migrateDocumentForVerification(document, migrateDsl);

  expect(migrateDsl.mock.calls[0]![0]).not.toHaveProperty('outline');
  expect(migrated).toEqual(document);
  expect(migrated.outline).toBe(outline);
});

describe('opening a course', () => {
  test('reads it once, and answers null for one that is not there', async () => {
    const there = reading(course());
    await expect(accessDocument('stage-1', there)).resolves.toEqual({ document: course() });
    expect(there.store.loadDocument).toHaveBeenCalledExactlyOnceWith('stage-1');
    await expect(accessDocument('stage-1', reading(null))).resolves.toEqual({ document: null });
  });

  const scene = { id: 'a', stageId: 'stage-1', type: 'slide', title: 'A', order: 0 };
  test.each([
    ['another course', course({ stage: { ...course().stage, id: 'stage-2' } })],
    ['another format', course({ dslVersion: '99.0.0' })],
    ['a page without content', course({ scenes: [scene] as never })],
  ])('refuses %s', async (_what, document) => {
    await expect(accessDocument('stage-1', reading(document))).rejects.toThrow('"stage-1"');
  });
});

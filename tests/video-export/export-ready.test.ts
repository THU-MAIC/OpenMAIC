import { describe, expect, it } from 'vitest';
import { isExportReady } from '@/lib/export/export-ready';
import { isVideoExportReady } from '@/lib/video-export-app/export-ready';

const course = { scenes: [{}], generatingOutlines: [], failedOutlines: [] };
const generatingVideo = { v: { type: 'video', status: 'generating' } } as const;

describe('isVideoExportReady', () => {
  it('does not wait for a generating video, unlike the other exports', () => {
    expect(isExportReady(course, generatingVideo)).toBe(false);
    expect(isVideoExportReady(course, generatingVideo)).toBe(true);
  });

  it('keeps every other gate: pending images, unfinished pages, an empty course', () => {
    expect(
      isVideoExportReady(course, { ...generatingVideo, i: { type: 'image', status: 'pending' } }),
    ).toBe(false);
    expect(isVideoExportReady({ ...course, generatingOutlines: [{}] }, {})).toBe(false);
    expect(isVideoExportReady({ ...course, scenes: [] }, {})).toBe(false);
  });
});

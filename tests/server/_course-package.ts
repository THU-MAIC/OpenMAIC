/** A small course as a package, with real media, for the tests of its import and export. */
import { randomBytes } from 'node:crypto';
import JSZip from 'jszip';

import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';

export const IMAGE = randomBytes(2000);
export const VIDEO = randomBytes(9 * 1024 * 1024);
export const POSTER = randomBytes(500);
export const VOICE = randomBytes(1000);

export const slide = (elements: unknown[]) => ({
  id: 'canvas',
  viewportSize: 1000,
  viewportRatio: 0.5625,
  theme: {
    backgroundColor: '#ffffff',
    themeColors: ['#000000'],
    fontColor: '#000000',
    fontName: 'Arial',
  },
  elements,
});
const box = { left: 0, top: 0, width: 100, height: 100, rotate: 0 };

/** A course of two pages with an image, a video with a poster, and narration. */
export function manifest(changed: Partial<ClassroomManifest> = {}): ClassroomManifest {
  return {
    formatVersion: 1,
    exportedAt: '',
    appVersion: '',
    stage: { name: 'Tides', createdAt: 1, updatedAt: 1 },
    agents: [],
    scenes: [
      {
        type: 'slide',
        title: 'Moon',
        order: 0,
        content: {
          type: 'slide',
          canvas: slide([{ id: 'i', type: 'image', fixedRatio: true, src: 'gen_img', ...box }]),
        },
        actions: [{ id: 'a', type: 'speech', text: 'Hello', audioRef: 'audio/a.mp3' }],
      },
      {
        type: 'slide',
        title: 'Sea',
        order: 1,
        content: {
          type: 'slide',
          canvas: slide([{ id: 'v', type: 'video', autoplay: false, src: 'gen_vid', ...box }]),
        },
      },
    ],
    mediaIndex: {
      'audio/a.mp3': { type: 'audio', format: 'mp3', duration: 1.5 },
      'media/gen_img.png': { type: 'generated', mimeType: 'image/png' },
      'media/gen_vid.mp4': { type: 'generated', mimeType: 'video/mp4' },
    },
    ...changed,
  } as ClassroomManifest;
}

export const FILES: Record<string, Uint8Array | string> = {
  'audio/a.mp3': VOICE,
  'media/gen_img.png': IMAGE,
  'media/gen_vid.mp4': VIDEO,
  'media/gen_vid.poster.jpg': POSTER,
};

export async function packageOf(
  content: ClassroomManifest | string = manifest(),
  files = FILES,
): Promise<Buffer<ArrayBuffer>> {
  const zip = new JSZip();
  zip.file('manifest.json', typeof content === 'string' ? content : JSON.stringify(content));
  for (const [path, bytes] of Object.entries(files)) zip.file(path, bytes);
  return Buffer.from(await zip.generateAsync({ type: 'uint8array' }));
}

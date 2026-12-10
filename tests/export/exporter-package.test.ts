import { validateScene, type Slide } from '@openmaic/dsl';
import JSZip from 'jszip';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { exportClassroomZip, exportPptx } from '@openmaic/exporter';

async function importPptx(blob: Blob): Promise<Slide[]> {
  const buffer = await blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('../../lib/server/agent-runtime/import-pptx-worker.mjs', import.meta.url),
      {
        workerData: { buffer },
      },
    );
    worker.once('message', ({ slides, error }: { slides: Slide[]; error?: string }) =>
      error ? reject(new Error(error)) : resolve(slides),
    );
    worker.once('error', reject);
  });
}

const slide: Slide = {
  id: 'slide-1',
  viewportSize: 960,
  viewportRatio: 9 / 16,
  theme: {
    fontName: 'Arial',
    fontColor: '#000000',
    backgroundColor: '#ffffff',
    themeColors: ['#000000'],
  },
  background: { type: 'solid', color: '#ffffff' },
  elements: [
    {
      id: 'text-1',
      type: 'text',
      left: 96,
      top: 48,
      width: 420,
      height: 90,
      rotate: 0,
      content: '<p>Hello, OpenMAIC</p>',
      defaultFontName: 'Arial',
      defaultColor: '#000000',
    },
  ],
};

describe('standalone exporter', () => {
  it('preserves slide text and geometry through PowerPoint import, export, and reimport in Node', async () => {
    const initial = await exportPptx([slide]);
    const imported = await importPptx(initial);
    const reimported = await importPptx(await exportPptx(imported));

    for (const result of [imported, reimported]) {
      expect(result).toHaveLength(1);
      expect(
        validateScene({
          id: 'scene-1',
          stageId: 'stage-1',
          title: 'Slide 1',
          type: 'slide',
          order: 0,
          content: { type: 'slide', canvas: result[0] },
        }),
      ).toEqual({ valid: true });
      // The importer represents some PowerPoint text boxes as labeled shapes.
      // Compare the visible text and its position in the DSL.
      const textElements = result[0].elements.flatMap((element) => {
        const html =
          element.type === 'text'
            ? element.content
            : element.type === 'shape'
              ? element.text?.content
              : undefined;
        return html?.includes('Hello, OpenMAIC') ? [element] : [];
      });
      expect(textElements).toHaveLength(1);
      expect(textElements[0]).toMatchObject({ left: 96, top: 48, width: 420, height: 90 });
    }
  });

  it('archives a portable manifest and its supplied media bytes in Node', async () => {
    const manifest = {
      formatVersion: 1,
      exportedAt: '2026-12-09T00:00:00.000Z',
      appVersion: '0.0.0',
      stage: { name: 'Offline course', createdAt: 0, updatedAt: 0 },
      agents: [],
      scenes: [],
      mediaIndex: { 'media/image.png': { type: 'image' as const } },
    };
    const file = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
    const blob = await exportClassroomZip(manifest, new Map([['media/image.png', file]]));
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());

    expect(JSON.parse(await zip.file('manifest.json')!.async('string'))).toEqual(manifest);
    expect(await zip.file('media/image.png')!.async('uint8array')).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it('keeps a fetched JPEG background under the correct PPTX media type', async () => {
    const bytes = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
    const pptx = await exportPptx(
      [
        {
          ...slide,
          background: {
            type: 'image',
            image: { src: 'https://example.test/bg.jpg', size: 'cover' },
          },
        },
      ],
      { fetchAsset: async () => new Blob([bytes], { type: 'application/octet-stream' }) },
    );
    const zip = await JSZip.loadAsync(await pptx.arrayBuffer());
    const entry = zip.file(/^ppt\/media\/.*\.jpeg$/)[0];
    expect(entry).toBeDefined();
    expect(await entry.async('uint8array')).toEqual(bytes);
  });

  it('embeds a separate PNG fallback for SVG assets when exported in Node', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';
    const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
    const pptx = await exportPptx([
      { ...slide, background: { type: 'image', image: { src, size: 'cover' } } },
    ]);
    const zip = await JSZip.loadAsync(await pptx.arrayBuffer());
    const [png] = zip.file(/^ppt\/media\/.*\.png$/);
    const [vector] = zip.file(/^ppt\/media\/.*\.svg$/);
    const preview = await png.async('uint8array');

    expect(preview.slice(0, 8)).toEqual(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10));
    expect(await vector.async('string')).toBe(svg);
  });
});

import { validateScene, type Slide } from '@openmaic/dsl';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { exportClassroomZip, exportPptx } from '@openmaic/exporter';
import {
  assertPptxMediaReferenceParity,
  derivePptxMediaReferenceSet,
} from '@openmaic/exporter/pptx';
import { importPptxLocally } from '@/lib/document/local-parser/run';

async function importPptx(blob: Blob): Promise<Slide[]> {
  const { slides } = await importPptxLocally(new Uint8Array(await blob.arrayBuffer()), {
    maxSlides: 1,
    storeMedia: async () => 'asset',
  });
  return slides;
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

  it('keeps chart legends paired with their series through PowerPoint export and reimport', async () => {
    const data = {
      labels: ['Q1', 'Q2'],
      legends: ['R&D', '销售额\u000b📈', 'X-Axis Cost', '\u0001'],
      series: [
        [12, 18],
        [40, 37],
        [4, 9],
        [7, 3],
      ],
    };
    const chartSlide: Slide = {
      ...slide,
      elements: [
        {
          id: 'chart-1',
          type: 'chart',
          chartType: 'bar',
          left: 80,
          top: 40,
          width: 600,
          height: 300,
          rotate: 0,
          themeColors: ['#1875bc'],
          data,
        },
      ],
    };

    const file = await exportPptx([chartSlide]);
    const deck = await JSZip.loadAsync(await file.arrayBuffer());
    const [workbook] = deck.file(/^ppt\/embeddings\/.*\.xlsx$/);
    const sheet = await JSZip.loadAsync(await workbook.async('uint8array'));
    const headers = await sheet.file('xl/sharedStrings.xml')!.async('string');
    expect(headers).toContain('<t>X-Axis Cost</t>');
    expect(headers).toContain('<t>销售额 📈</t>');

    const [result] = await importPptx(file);
    expect(result.elements.find((element) => element.type === 'chart')?.data).toMatchObject({
      legends: ['R&D', '销售额 📈', 'X-Axis Cost', 'Series 4'],
      series: data.series,
    });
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

  it.each([
    ['bg.jpg', 'application/octet-stream'],
    ['cover', 'image/jpeg'],
  ])('embeds %s as a JPEG background', async (path, type) => {
    const bytes = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
    const pptx = await exportPptx(
      [
        {
          ...slide,
          background: {
            type: 'image',
            image: { src: `https://example.test/${path}`, size: 'cover' },
          },
        },
      ],
      { fetchAsset: async () => new Blob([bytes], { type }) },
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

  it('puts the PNG the host draws next to an SVG, and survives one it cannot draw', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';
    const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
    const slides: Slide[] = [
      { ...slide, background: { type: 'image', image: { src, size: 'cover' } } },
    ];
    const drawn = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 1);
    const asked: string[] = [];
    const preview = async (rasterizeSvg: () => Promise<Uint8Array>) => {
      const pptx = await exportPptx(slides, {
        rasterizeSvg: (bytes) => {
          asked.push(new TextDecoder().decode(bytes));
          return rasterizeSvg();
        },
      });
      const zip = await JSZip.loadAsync(await pptx.arrayBuffer());
      return zip.file(/^ppt\/media\/.*\.png$/)[0].async('uint8array');
    };

    expect(await preview(async () => drawn)).toEqual(drawn);
    const fallback = await preview(async () => {
      throw new Error('not an SVG');
    });
    expect(fallback.slice(0, 8)).toEqual(drawn.slice(0, 8));
    expect(fallback.length).toBeGreaterThan(drawn.length);
    expect(asked).toEqual([svg, svg]);
  });

  it('asks for every media reference of a slide', () => {
    const withMedia = {
      ...slide,
      background: { type: 'image', image: { src: 'background' } },
      elements: [
        { id: 'image', type: 'image', src: 'image' },
        { id: 'video', type: 'video', src: 'video-src', mediaRef: 'video-ref', poster: 'poster' },
        { id: 'audio', type: 'audio', src: 'audio' },
      ],
    } as unknown as Slide;
    const refs = derivePptxMediaReferenceSet([withMedia]);
    expect([...refs]).toEqual(['background', 'image', 'video-src', 'video-ref', 'poster', 'audio']);
    expect(() => assertPptxMediaReferenceParity([withMedia], refs)).not.toThrow();
    expect(() =>
      assertPptxMediaReferenceParity([withMedia], new Set([...refs, 'manifest-only'])),
    ).toThrow(/manifest-only/);
  });
});

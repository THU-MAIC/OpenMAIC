import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';
import type { Slide } from '@openmaic/dsl';
import { exportPptx, parseSvgPath } from '@openmaic/exporter/pptx';

const PNG_1X1_BASE64 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=';

function baseSlide(overrides: Partial<Slide> = {}): Slide {
  return {
    id: 'slide-1',
    viewportSize: 1000,
    viewportRatio: 0.5625,
    background: { type: 'solid', color: '#ffffff' },
    theme: {
      fontName: 'Arial',
      fontColor: '#111111',
      backgroundColor: '#ffffff',
      themeColors: ['#2563eb'],
    },
    elements: [],
    ...overrides,
  };
}

async function readSlideZip(slides: Slide[], options?: Parameters<typeof exportPptx>[1]) {
  const blob = await exportPptx(slides, options);
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('ppt/slides/slide1.xml')!.async('string');
  const rels = (await zip.file('ppt/slides/_rels/slide1.xml.rels')?.async('string')) ?? '';
  return { zip, xml, rels };
}

describe('PPTX exporter rebuilt element paths', () => {
  it('exports gradient backgrounds, rich-text formatting, lists, links, and shadow offsets', async () => {
    const slide = baseSlide({
      background: {
        type: 'gradient',
        gradient: {
          type: 'linear',
          rotate: 90,
          colors: [
            { pos: 0, color: '#000000' },
            { pos: 100, color: '#ffffff' },
          ],
        },
      },
      elements: [
        {
          id: 'text-rich',
          type: 'text',
          left: 50,
          top: 40,
          width: 400,
          height: 160,
          rotate: 0,
          defaultFontName: 'Inter',
          defaultColor: '#222222',
          fill: '#f0f0f0',
          opacity: 0.8,
          wordSpace: 4,
          lineHeight: 1.5,
          paragraphSpace: 8,
          vertical: true,
          shadow: { h: 8, v: 4, blur: 6, color: '#000000' },
          outline: { width: 2, color: '#336699', style: 'dashed' },
          link: { type: 'web', target: 'https://example.org/docs' },
          content:
            '<p data-indent="1"><span style="font-family: &quot;Source Sans 3&quot;, sans-serif; font-size: 20px; color: #cc0000; background-color: #ffff00; text-decoration: underline line-through"><strong><em>Bold</em></strong></span><br/><sup>2</sup><sub>i</sub><a href="https://example.org/inline">Link</a></p><ul><li>Bullet item</li></ul><ol><li>Numbered item</li></ol>',
        },
      ],
    });

    const { xml, rels } = await readSlideZip([slide], {
      speakerNotes: ['Remember to explain the gradient.'],
    });

    expect(xml).toContain('808080');
    expect(xml).toContain('typeface="Source Sans 3"');
    expect(xml).toContain('vert="eaVert"');
    expect(xml).toContain('Bold');
    expect(xml).toContain('Bullet item');
    expect(xml).toContain('Numbered item');
    expect(xml).toContain('<a:buAutoNum');
    expect(xml).toContain('<a:buChar');
    expect(xml).toContain('lvl="1"');
    expect(xml).toContain('<a:outerShdw');
    expect(rels).toContain('https://example.org/docs');
    expect(rels).toContain('https://example.org/inline');
  });

  it('exports standard shapes, special SVG shapes, pattern overlays, and cropped images', async () => {
    const slide = baseSlide({
      elements: [
        {
          id: 'shape-std',
          type: 'shape',
          left: 40,
          top: 40,
          width: 180,
          height: 100,
          rotate: 15,
          viewBox: [100, 100],
          path: 'M 0 0 L 100 0 L 100 100 L 0 100 Z',
          fixedRatio: false,
          fill: '#1e40af',
          gradient: {
            type: 'linear',
            rotate: 0,
            colors: [
              { pos: 0, color: '#ff0000' },
              { pos: 100, color: '#0000ff' },
            ],
          },
          outline: { width: 2, color: '#111111', style: 'dotted' },
          pattern: PNG_1X1_BASE64,
          text: {
            content: '<p>Shape Label</p>',
            defaultColor: '#ffffff',
            defaultFontName: 'Inter',
            align: 'middle',
          },
        },
        {
          id: 'shape-special',
          type: 'shape',
          left: 260,
          top: 40,
          width: 120,
          height: 120,
          rotate: 0,
          viewBox: [100, 100],
          path: 'M 10 10 L 90 90',
          fixedRatio: true,
          fill: '#10b981',
          special: true,
          outline: { width: 3, color: '#065f46', style: 'solid' },
        },
        {
          id: 'img-cropped',
          type: 'image',
          left: 420,
          top: 40,
          width: 200,
          height: 120,
          rotate: 0,
          fixedRatio: true,
          src: PNG_1X1_BASE64,
          flipH: true,
          filters: { opacity: '75%' },
          clip: {
            shape: 'ellipse',
            range: [
              [10, 20],
              [90, 80],
            ],
          },
        },
      ],
    });

    const { zip, xml } = await readSlideZip([slide]);

    expect(xml).toContain('Shape Label');
    expect(xml).toContain('<a:custGeom>');
    expect(xml).toContain('prst="ellipse"');
    expect(zip.file(/^ppt\/media\/.*\.svg$/).length).toBeGreaterThanOrEqual(1);
    expect(zip.file(/^ppt\/media\/.*\.png$/).length).toBeGreaterThanOrEqual(2);
  });

  it('exports themed tables with merged cells and radial/stacked charts', async () => {
    const slide = baseSlide({
      elements: [
        {
          id: 'table-merged',
          type: 'table',
          left: 40,
          top: 40,
          width: 400,
          height: 150,
          rotate: 0,
          outline: { width: 1, color: '#cbd5e1', style: 'solid' },
          cellMinHeight: 36,
          colWidths: [0.5, 0.5],
          theme: {
            color: '#2563eb',
            rowHeader: true,
            rowFooter: false,
            colHeader: false,
            colFooter: false,
          },
          data: [
            [
              {
                id: 'c00',
                colspan: 2,
                rowspan: 1,
                text: 'Merged Header',
                style: { bold: true, color: '#ffffff' },
              },
              { id: 'c01', colspan: 1, rowspan: 1, text: 'Hidden' },
            ],
            [
              {
                id: 'c10',
                colspan: 1,
                rowspan: 1,
                text: 'Cell A',
                style: { backcolor: '#fef08a' },
              },
              { id: 'c11', colspan: 1, rowspan: 1, text: 'Cell B' },
            ],
          ],
        },
        {
          id: 'chart-ring',
          type: 'chart',
          chartType: 'ring',
          left: 480,
          top: 40,
          width: 300,
          height: 240,
          rotate: 0,
          themeColors: ['#2563eb', '#16a34a'],
          fill: '#f8fafc',
          outline: { width: 1, color: '#cbd5e1', style: 'solid' },
          data: {
            labels: ['Alpha', 'Beta', 'Gamma'],
            legends: ['Share'],
            series: [[40, 35, 25]],
          },
        },
      ],
    });

    const { zip, xml } = await readSlideZip([slide]);

    expect(xml).toContain('Merged Header');
    expect(xml).not.toContain('Hidden');
    expect(xml).toContain('Cell A');
    expect(xml).toContain('FEF08A');
    expect(zip.file(/^ppt\/charts\/chart\d+\.xml$/).length).toBe(1);
  });

  it('falls back to SVG image for latex elements with path only and embeds video with captured poster', async () => {
    const captureVideoPoster = vi.fn(async () => PNG_1X1_BASE64);
    const slide = baseSlide({
      elements: [
        {
          id: 'latex-svg-only',
          type: 'latex',
          left: 40,
          top: 40,
          width: 160,
          height: 60,
          rotate: 0,
          latex: '',
          path: 'M 0 0 L 100 0 L 100 40 Z',
          color: '#111111',
          strokeWidth: 2,
          viewBox: [100, 40],
        },
        {
          id: 'video-1',
          type: 'video',
          left: 240,
          top: 40,
          width: 320,
          height: 180,
          rotate: 0,
          autoplay: false,
          src: 'https://assets.example/lesson.mp4',
        },
      ],
    });

    const { zip } = await readSlideZip([slide], {
      fetchAsset: async () => new Blob([new Uint8Array([0, 0, 0, 24])], { type: 'video/mp4' }),
      captureVideoPoster,
    });

    expect(captureVideoPoster).toHaveBeenCalledWith('https://assets.example/lesson.mp4', 320, 180);
    expect(zip.file(/^ppt\/media\/.*\.mp4$/).length).toBe(1);
    expect(zip.file(/^ppt\/media\/.*\.svg$/).length).toBe(1);
  });

  it('validates and labels SVG path commands via parseSvgPath', () => {
    const parsed = parseSvgPath('M 0 0 L 10 20 Z');
    expect(parsed.map((cmd) => cmd.type)).toEqual(['M', 'L', 'Z']);
    expect(() => parseSvgPath('not-a-path')).toThrow();
  });
});

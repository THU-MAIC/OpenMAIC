// @vitest-environment jsdom
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import type { PPTShapeElement, Slide } from '@openmaic/dsl';
import { shapeToTextFallback } from '@openmaic/geometry';
import { buildPptxBlob } from '@/lib/export/use-export-pptx';

const shape: PPTShapeElement = {
  id: 'shape',
  type: 'shape',
  left: 40,
  top: 60,
  width: 200,
  height: 100,
  rotate: 25,
  viewBox: [100, 100],
  path: 'M0 0 Z1 1',
  fixedRatio: false,
  fill: '#14243c',
  text: {
    content: '<p>保留的文字</p>',
    defaultColor: '#ffffff',
    defaultFontName: 'Arial',
    align: 'bottom',
  },
};
async function exported(element: Slide['elements'][number] | null, useSdk = false) {
  const slide: Slide = {
    id: 'slide',
    viewportSize: 1000,
    viewportRatio: 0.5625,
    theme: { fontName: 'Arial', fontColor: '#000', backgroundColor: '#fff', themeColors: ['#000'] },
    elements: element ? [element] : [],
  };
  const blob = await buildPptxBlob([slide], [], 0.5625, 1000, 100, 1, undefined, undefined, useSdk);
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('ppt/slides/slide1.xml')!.async('string');
  const relationships = (await zip.file('ppt/slides/_rels/slide1.xml.rels')?.async('string')) ?? '';
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  expect(document.getElementsByTagName('parsererror')).toHaveLength(0);
  return {
    xml,
    relationships,
    nodes: Array.from(document.getElementsByTagName('p:sp'), (node) => node.outerHTML),
  };
}
describe('PPTX shared bad-shape recovery', () => {
  it.each([
    { path: 'M0 0 Z1 1' },
    { path: 'M0 0 L100 100', viewBox: [0, 100] as [number, number] },
    { path: 'M0 0 Z1 1', special: true },
  ])('exports historical bad geometry identically to generated fallback text', async (patch) => {
    const bad = { ...shape, ...patch };
    const before = structuredClone(bad);
    const historical = await exported(bad);
    const generated = await exported(shapeToTextFallback(bad));
    expect(historical.xml).toContain('保留的文字');
    expect(historical.nodes).toEqual(generated.nodes);
    expect(historical.xml).toContain('anchor="b"');
    expect(historical.xml).toContain('14243C');
    expect(historical.xml).not.toMatch(/NaN|Infinity/);
    expect(bad).toEqual(before);
  });
  it.each([false, true])('exports a page link within a text (SDK: %s)', async (useSdk) => {
    const content = '<p><a href="#slide-slide">First</a> <a href="#slide-gone">Gone</a></p>';
    const { relationships } = await exported(
      { ...shape, path: 'M0 0 L100 100 Z', text: { ...shape.text!, content } },
      useSdk,
    );
    expect(relationships).toContain('Target="slide1.xml"');
    expect(relationships).not.toContain('#slide-');
  });
  it('omits bad shapes without labels', async () => {
    expect((await exported({ ...shape, text: undefined })).nodes).toEqual([]);
  });
  it.each([
    {
      link: { type: 'web' as const, target: 'https://example.org/lesson' },
      target: 'https://example.org/lesson',
    },
    { link: { type: 'slide' as const, target: 'slide' }, target: 'slide1.xml' },
  ])('preserves $link.type links in recovered text', async ({ link, target }) => {
    const bad = { ...shape, link };
    const historical = await exported(bad);
    const generated = await exported(shapeToTextFallback(bad));
    expect(historical.nodes).toEqual(generated.nodes);
    const linkId = historical.xml.match(/<a:hlinkClick r:id="(rId\d+)"/)?.[1];
    expect(linkId).toBeDefined();
    expect(historical.relationships).toContain(`Id="${linkId}"`);
    expect(historical.relationships).toContain(`Target="${target}"`);
  });
});

describe.each([
  { exporter: 'legacy', useSdk: false },
  { exporter: 'SDK', useSdk: true },
])('PPTX closed subpaths ($exporter exporter)', ({ useSdk }) => {
  it.each([
    { segment: 'a20 20 0 0 1 40 0', drawingCommand: 'cubicBezTo' },
    { segment: 'l40 0', drawingCommand: 'lnTo' },
  ])('preserves $segment after closing a subpath', async ({ segment, drawingCommand }) => {
    const closedSubpaths = 'M0 0 L5 5 Z M20 50 L30 60 Z';
    const implicitMove = await exported({ ...shape, path: `${closedSubpaths} ${segment}` }, useSdk);
    const explicitMove = await exported(
      { ...shape, path: `${closedSubpaths} M20 50 ${segment}` },
      useSdk,
    );

    expect(implicitMove.xml).toMatch(
      new RegExp(`<a:close\\s*/><a:moveTo>.*?</a:moveTo><a:${drawingCommand}>`),
    );
    expect(implicitMove.nodes).toEqual(explicitMove.nodes);
  });
});

import { readFileSync } from 'node:fs';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { importPptx } from '../src/import-pipeline';

const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
  'xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" ' +
  'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';

const fraction = (num: string, den: string) =>
  `<a14:m><m:oMath><m:f><m:num><m:r><m:t>${num}</m:t></m:r></m:num>` +
  `<m:den><m:r><m:t>${den}</m:t></m:r></m:den></m:f></m:oMath></a14:m>`;

const shape = (id: number, paragraph: string) =>
  `<p:sp ${NS}><p:nvSpPr><p:cNvPr id="${id}" name="Box ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
  `<p:spPr><a:xfrm><a:off x="914400" y="${id * 9144}"/><a:ext cx="3657600" cy="914400"/></a:xfrm>` +
  `<a:prstGeom prst="rect"/></p:spPr><p:txBody><a:bodyPr/><a:p>${paragraph}</a:p></p:txBody></p:sp>`;

/** A deck with one standalone formula and one inside a line of text. */
async function deckWithFormulas(): Promise<ArrayBuffer> {
  const zip = await JSZip.loadAsync(
    readFileSync(new URL('./fixtures/color-cache-collision.pptx', import.meta.url)),
  );
  const path = 'ppt/slides/slide1.xml';
  const xml = await zip.file(path)!.async('string');
  const standalone =
    `<mc:AlternateContent ${NS}><mc:Choice Requires="a14">` +
    `${shape(100, fraction('a', 'b'))}</mc:Choice></mc:AlternateContent>`;
  const inline = shape(200, `<a:r><a:t>Ratio </a:t></a:r>${fraction('c', 'd')}`);
  zip.file(path, xml.replace('</p:spTree>', `${standalone}${inline}</p:spTree>`));
  return zip.generateAsync({ type: 'arraybuffer' });
}

describe('importPptx · formulas', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('converts standalone and inline formulas to LaTeX without a network request', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network is unavailable'));
    vi.stubGlobal('fetch', fetchMock);

    const [slide] = await importPptx(await deckWithFormulas());

    expect(slide.elements).toContainEqual(
      expect.objectContaining({ type: 'latex', latex: '\\frac{a}{b}' }),
    );
    expect(JSON.stringify(slide.elements)).toContain('\\\\frac{c}{d}');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

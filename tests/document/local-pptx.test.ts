/** The PPTX extractor built into the server, run as an upload's extraction runs it. */
import JSZip from 'jszip';
import PptxGenJS from 'pptxgenjs';
import { describe, expect, it, vi } from 'vitest';

import { getDocumentExtractorProviders } from '@/lib/document';
import { DOCUMENT_MIME_TYPES } from '@/lib/document/mime';
import type { DocumentExtractorProvider } from '@/lib/document/types';
import {
  planSourceExtraction,
  runSourceExtraction,
} from '@/lib/server/material-extraction/extract';

const PPTX = DOCUMENT_MIME_TYPES.pptx;
const IMAGE =
  'image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jLfkAAAAASUVORK5CYII=';

const localPptx = getDocumentExtractorProviders().find(({ id }) => id === 'local-pptx')!;

async function extract(bytes: Buffer, providers: DocumentExtractorProvider[] = [localPptx]) {
  const plan = await planSourceExtraction({ bytes, mime: PPTX }, 'lesson.pptx', {
    services: { document: null },
    mediaProviders: () => [],
    providers: () => providers,
    configuredProviderIds: () => providers.map(({ id }) => id),
  });
  return runSourceExtraction(plan, 'lesson.pptx');
}

async function presentation(imageOnly = false) {
  const deck = new PptxGenJS();
  if (!imageOnly) {
    deck.addSlide().addText('First XML slide');
  }
  deck.addSlide().addImage({ data: IMAGE, x: 0, y: 0, w: 1, h: 1, altText: 'Image description' });
  if (!imageOnly) {
    const slide = deck.addSlide();
    slide.addText([{ text: 'Final ' }, { text: 'XML slide', options: { bold: true } }]);
    slide.addTable([[{ text: 'Term' }, { text: 'Meaning' }]]);
    slide.addChart(deck.ChartType.bar, [
      { name: 'Revenue', labels: ['2024', '2025'], values: [10, 20] },
    ]);
    slide.addChart(
      deck.ChartType.bar,
      [{ name: 'Costs', labels: ['2024', '2025'], values: [0, 7.5] }],
      { catLabelFormatCode: '0' },
    );
    slide.addChart(
      deck.ChartType.line,
      [{ name: 'Users', labels: ['46098', '46112'], values: [16504, 107753] }],
      {
        catLabelFormatCode: 'm"月"d"日";@',
        showCatAxisTitle: true,
        catAxisTitle: 'Date',
        showValAxisTitle: true,
        valAxisTitle: 'User count (people)',
      },
    );
    slide.addNotes('Speaker note for the final XML slide');
  }
  const zip = await JSZip.loadAsync(
    Buffer.from((await deck.write({ outputType: 'nodebuffer' })) as Uint8Array),
  );
  if (!imageOnly) {
    const xml = await zip.file('ppt/presentation.xml')!.async('string');
    zip.file(
      'ppt/presentation.xml',
      xml.replace(/<p:sldIdLst>([\s\S]*?)<\/p:sldIdLst>/, (_all, list: string) => {
        return `<p:sldIdLst>${[...(list.match(/<p:sldId\s[^>]*\/>/g) ?? [])].reverse().join('')}</p:sldIdLst>`;
      }),
    );
  }
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  return { buffer };
}

describe('the local PPTX extractor', () => {
  it('extracts PPTX locally in order with slide numbers, notes, table cells, and chart data', async () => {
    const result = await extract((await presentation()).buffer);

    expect(result.extractor.id).toBe('local-pptx');
    expect(result.stats.pages).toBe(3);
    expect(result.text).toBe(
      '## Slide 1\n\nFinal XML slide\n\nTerm | Meaning\n\nRevenue\n2024 | 10\n2025 | 20\n\nCosts\n2024 | 0\n2025 | 7.5\n\nHorizontal axis: Date\n\nVertical axis: User count (people)\n\nUsers\n3月17日 | 16504\n3月31日 | 107753\n\nSpeaker notes:\nSpeaker note for the final XML slide\n\n## Slide 3\n\nFirst XML slide',
    );
    expect(result.images).toEqual([]);
  });

  it('shows chart dates by their number format', async () => {
    const deck = new PptxGenJS();
    deck
      .addSlide()
      .addChart(
        deck.ChartType.line,
        [{ name: 'Visitors', labels: ['46023', '46054'], values: [120, 150] }],
        { catLabelFormatCode: 'm/d/yyyy' },
      );
    const buffer = Buffer.from((await deck.write({ outputType: 'nodebuffer' })) as Uint8Array);

    const result = await extract(buffer);
    expect(result.text).toBe('## Slide 1\n\nVisitors\n1/1/2026 | 120\n2/1/2026 | 150');
  });

  it('preserves native equations as LaTeX and decodes font-encoded symbols', async () => {
    const deck = new PptxGenJS();
    const slide = deck.addSlide();
    const mathNamespace = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
    const math = (body: string) => `<m:oMath xmlns:m="${mathNamespace}">${body}</m:oMath>`;
    slide.addText('Square: INLINE_FORMULA');
    slide.addText([{ text: 'Compare: xSYMBOL_RUN' }, { text: '5' }]);
    slide.addFormula({
      omml: math(
        '<m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f>',
      ),
      x: 1,
      y: 2,
      w: 4,
      h: 1,
    });
    const zip = await JSZip.loadAsync(
      Buffer.from((await deck.write({ outputType: 'nodebuffer' })) as Uint8Array),
    );
    const slidePath = 'ppt/slides/slide1.xml';
    const xml = await zip.file(slidePath)!.async('string');
    const power = math(
      '<m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup>',
    );
    zip.file(
      slidePath,
      xml
        .replace(/INLINE_FORMULA<\/a:t>\s*<\/a:r>/, `</a:t></a:r>${power}`)
        .replace(
          /SYMBOL_RUN<\/a:t>\s*<\/a:r>/,
          '</a:t></a:r><a:r><a:rPr><a:sym typeface="Symbol"/></a:rPr><a:t>\uF0A3</a:t></a:r>',
        ),
    );
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await extract(buffer);
    expect(result.text).toContain('Square: $x^{2}$');
    expect(result.text).toContain('$$\\frac{1}{2}$$');
    expect(result.text).toContain('Compare: x≤5');
  });

  it('preserves ordinary PPTX superscripts and subscripts when joining text runs', async () => {
    const deck = new PptxGenJS();
    deck
      .addSlide()
      .addText([
        { text: '10' },
        { text: '3', options: { superscript: true } },
        { text: ', H' },
        { text: '2', options: { subscript: true } },
        { text: 'O, x' },
        { text: '1', options: { superscript: true } },
        { text: '2', options: { superscript: true, bold: true } },
        { text: ' + 5' },
      ]);
    const buffer = Buffer.from((await deck.write({ outputType: 'nodebuffer' })) as Uint8Array);

    const result = await extract(buffer);
    expect(result.text).toBe('## Slide 1\n\n10^{3}, H_{2}O, x^{12} + 5');
  });

  it('offers OCR guidance for an image-only file even when it has image alt text', async () => {
    const { buffer } = await presentation(true);
    await expect(extract(buffer)).rejects.toMatchObject({
      reasonCode: 'pptx_no_text',
      retryable: false,
      message: expect.stringContaining('supports PPTX OCR'),
    });
  });

  it('tries configured Olive first and reads the slides locally if the service fails', async () => {
    const olive = getDocumentExtractorProviders().find(({ id }) => id === 'olive-document')!;
    const service = vi.fn(async () => {
      throw Object.assign(new Error('Unavailable'), { status: 503 });
    });
    const { buffer } = await presentation();
    const plan = await planSourceExtraction({ bytes: buffer, mime: PPTX }, 'lesson.pptx', {
      services: { document: null },
      configuredProviderIds: () => [olive.id],
      providers: () => [localPptx, { ...olive, extract: service }],
    });

    const result = await runSourceExtraction(plan, 'lesson.pptx');
    expect(service).toHaveBeenCalledOnce();
    expect(result.extractor.id).toBe('local-pptx');
    expect(result.text).toContain('First XML slide');
  });

  it('keeps an image-only file retryable after a temporary failure of the configured service', async () => {
    const { buffer } = await presentation(true);
    const service = vi.fn(async () => {
      throw Object.assign(new Error('Unavailable'), { status: 503 });
    });
    await expect(
      extract(buffer, [{ ...localPptx, id: 'mineru-cloud', extract: service }, localPptx]),
    ).rejects.toMatchObject({
      message: expect.stringContaining('local-pptx: No editable text'),
      reasonCode: undefined,
      retryable: true,
    });
    expect(service).toHaveBeenCalledOnce();
  });
});

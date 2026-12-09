/**
 * Material analysis as a run calls it: the owner's extraction services from
 * the document and speech slots, and no extractor named by the caller.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import PptxGenJS from 'pptxgenjs';

import { DOCUMENT_MIME_TYPES } from '@/lib/document/mime';
import { getDocumentExtractorProviders } from '@/lib/document';
import { StepRefusal } from '@/lib/server/generation/steps/context';
import {
  analyzeMaterial,
  type MaterialAnalysisInput,
} from '@/lib/server/generation/steps/material-analysis';
import type { ExtractionServices } from '@/lib/server/material-extraction/services';
import {
  planSourceExtraction,
  runSourceExtraction,
} from '@/lib/server/material-extraction/extract';
import type { ModelConfigFile } from '@/lib/server/model-config/openmaic-yml';

import { testLogger } from './helpers';

const mocks = vi.hoisted(() => ({
  isServerConfiguredProvider: vi.fn(() => false),
  parseWithMinerUCloud: vi.fn(),
  checkClientDocumentExtractorBaseUrl: vi.fn(),
  extractMedia: vi.fn(),
}));

vi.mock('@/lib/server/provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/provider-config')>()),
  isServerConfiguredProvider: mocks.isServerConfiguredProvider,
}));
// No model configuration beyond what each case installs.
vi.mock('@/lib/server/model-config/deployment-layer', () => ({
  loadDeploymentLayer: () => ({ layer: null, legacy: false, notices: [] }),
}));
vi.mock('@/lib/pdf/mineru-cloud', () => ({
  parseWithMinerUCloud: mocks.parseWithMinerUCloud,
}));
vi.mock('@/lib/server/client-extractor-endpoint', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/client-extractor-endpoint')>()),
  checkClientDocumentExtractorBaseUrl: mocks.checkClientDocumentExtractorBaseUrl,
}));
vi.mock('@/lib/document', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document')>()),
  extractMedia: mocks.extractMedia,
}));

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX = DOCUMENT_MIME_TYPES.pptx;
const IMAGE =
  'image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jLfkAAAAASUVORK5CYII=';

function source(text: string, mimeType: string, fileName: string) {
  const buffer = Buffer.from(text, 'utf8');
  return { fileName, fileSize: buffer.byteLength, mimeType, buffer };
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
  return { buffer, mimeType: PPTX, fileName: 'lesson.pptx', fileSize: buffer.length };
}

/** The deployment's configuration; `legacy` when it was translated from the old variables. */
async function deploymentSlots(config: ModelConfigFile, { legacy = false } = {}) {
  (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests({
    layer: { source: 'deployment', config },
    legacy,
    notices: [],
  });
}

/** Analyse one material with the services the slots resolve to, as a run does. */
async function analyze(material: MaterialAnalysisInput['source'], services?: ExtractionServices) {
  const { resolveExtractionServices } = await import('@/lib/server/material-extraction/services');
  return analyzeMaterial(
    {
      source: material,
      services: services ?? (await resolveExtractionServices()),
      request: {},
      redactCallerInput: false,
    },
    { log: testLogger() },
  );
}

async function refusal(material: ReturnType<typeof source>, services?: ExtractionServices) {
  const failure = await analyze(material, services).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(StepRefusal);
  return failure as StepRefusal;
}

describe('material analysis from the slots', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    mocks.isServerConfiguredProvider.mockReset().mockReturnValue(false);
    mocks.parseWithMinerUCloud.mockReset().mockResolvedValue({
      text: 'cloud parsed text',
      images: [],
      metadata: { pageCount: 1, parser: 'mineru-cloud', textFormat: 'markdown' },
    });
    mocks.checkClientDocumentExtractorBaseUrl.mockReset().mockResolvedValue({
      ok: false,
      message: 'document endpoint refused',
    });
    mocks.extractMedia.mockReset().mockResolvedValue({
      metadata: { providerId: 'local-ffmpeg' },
      transcript: [],
      keyframes: [],
    });
  });

  it("hands the caller's signal to the extractor, which stops its requests on it", async () => {
    await deploymentSlots({
      providers: { mc: { preset: 'mineru-cloud', apiKey: 'slot-key' } },
      slots: { document: 'mc' },
    });
    const { resolveExtractionServices } = await import('@/lib/server/material-extraction/services');
    const controller = new AbortController();
    await analyzeMaterial(
      {
        source: source('%PDF-1.4', 'application/pdf', 'lesson.pdf'),
        services: await resolveExtractionServices(),
        request: {},
        redactCallerInput: false,
      },
      { log: testLogger(), signal: controller.signal },
    );
    expect(mocks.parseWithMinerUCloud).toHaveBeenCalledWith(
      expect.objectContaining({ signal: controller.signal }),
      expect.any(Buffer),
      'lesson.pdf',
    );
  });

  it("uses the document slot's service and key", async () => {
    await deploymentSlots({
      providers: { mc: { preset: 'mineru-cloud', apiKey: 'slot-key' } },
      slots: { document: 'mc' },
    });
    const result = await analyze(source('%PDF-1.4', 'application/pdf', 'lesson.pdf'));

    expect(result.text).toBe('cloud parsed text');
    expect(mocks.parseWithMinerUCloud).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'mineru-cloud', apiKey: 'slot-key' }),
      expect.any(Buffer),
      'lesson.pdf',
    );
  });

  it('extracts PPTX locally in order with slide numbers, notes, table cells, and chart data', async () => {
    await deploymentSlots({});
    const result = await analyze(await presentation());

    expect(result.metadata).toMatchObject({ parser: 'local-pptx', pageCount: 3 });
    expect(result.text).toBe(
      '## Slide 1\n\nFinal XML slide\n\nTerm | Meaning\n\nRevenue\n2024 | 10\n2025 | 20\n\nCosts\n2024 | 0\n2025 | 7.5\n\nHorizontal axis: Date\n\nVertical axis: User count (people)\n\nUsers\n3月17日 | 16504\n3月31日 | 107753\n\nSpeaker notes:\nSpeaker note for the final XML slide\n\n## Slide 3\n\nFirst XML slide',
    );
    expect(result.images).toEqual([]);
    expect(mocks.parseWithMinerUCloud).not.toHaveBeenCalled();
  });

  it('keeps a configured PPTX service ahead of local extraction', async () => {
    await deploymentSlots({
      providers: { mc: { preset: 'mineru-cloud', apiKey: 'slot-key' } },
      slots: { document: 'mc' },
    });

    expect((await analyze(await presentation())).text).toBe('cloud parsed text');
    expect(mocks.parseWithMinerUCloud).toHaveBeenCalledOnce();
  });

  it('preserves native equations as LaTeX and decodes font-encoded symbols', async () => {
    await deploymentSlots({});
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

    const result = await analyze({
      buffer,
      fileName: 'formulas.pptx',
      fileSize: buffer.length,
      mimeType: PPTX,
    });
    expect(result.text).toContain('Square: $x^{2}$');
    expect(result.text).toContain('$$\\frac{1}{2}$$');
    expect(result.text).toContain('Compare: x≤5');
  });

  it('preserves ordinary PPTX superscripts and subscripts when joining text runs', async () => {
    await deploymentSlots({});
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

    const result = await analyze({
      buffer,
      fileName: 'text-scripts.pptx',
      fileSize: buffer.length,
      mimeType: PPTX,
    });
    expect(result.text).toBe('## Slide 1\n\n10^{3}, H_{2}O, x^{12} + 5');
  });

  it('offers OCR guidance for image-only PPTX even when it has image alt text', async () => {
    await deploymentSlots({ slots: { document: null } });
    const deck = await presentation(true);
    await expect(analyze(deck)).rejects.toMatchObject({
      reasonCode: 'pptx_no_text',
      retryable: false,
      message: expect.stringContaining('supports PPTX OCR'),
    });
    expect(mocks.parseWithMinerUCloud).not.toHaveBeenCalled();

    const plan = await planSourceExtraction({ bytes: deck.buffer, mime: PPTX }, deck.fileName, {
      services: { document: null },
      mediaProviders: () => [],
      providers: () =>
        getDocumentExtractorProviders().filter((provider) => !provider.requiresServiceConfig),
    });
    await expect(runSourceExtraction(plan, deck.fileName)).rejects.toMatchObject({
      reasonCode: 'pptx_no_text',
      retryable: false,
    });
  });

  it('keeps an image-only PPTX retryable after a temporary failure from the configured service', async () => {
    await deploymentSlots({
      providers: { mc: { preset: 'mineru-cloud', apiKey: 'slot-key' } },
      slots: { document: 'mc' },
    });
    mocks.parseWithMinerUCloud.mockRejectedValueOnce(
      Object.assign(new Error('Unavailable'), { status: 503 }),
    );
    const { resolveExtractionServices } = await import('@/lib/server/material-extraction/services');
    const deck = await presentation(true);
    const plan = await planSourceExtraction({ bytes: deck.buffer, mime: PPTX }, deck.fileName, {
      services: await resolveExtractionServices(),
      mediaProviders: () => [],
      providers: () =>
        getDocumentExtractorProviders().filter(
          (provider) => provider.id === 'mineru-cloud' || provider.id === 'local-pptx',
        ),
    });
    await expect(runSourceExtraction(plan, deck.fileName)).rejects.toMatchObject({
      message: expect.stringContaining('local-pptx: No editable text'),
      reasonCode: undefined,
      retryable: true,
    });
    expect(mocks.parseWithMinerUCloud).toHaveBeenCalledOnce();
  });

  it('uses the document default translated from the legacy provider variables', async () => {
    // What loadDeploymentLayer builds from PDF_MINERU_CLOUD_API_KEY alone.
    await deploymentSlots(
      {
        providers: { 'mineru-cloud': { preset: 'mineru-cloud', apiKey: 'env-key' } },
        slots: { document: 'mineru-cloud' },
      },
      { legacy: true },
    );
    await analyze(source('%PDF-1.4', 'application/pdf', 'lesson.pdf'));

    expect(mocks.parseWithMinerUCloud).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'mineru-cloud', apiKey: 'env-key' }),
      expect.any(Buffer),
      'lesson.pdf',
    );
  });

  it('uses no document service, even an operator-configured one, once the slot is off', async () => {
    mocks.isServerConfiguredProvider.mockReturnValue(true);
    await deploymentSlots({ slots: { document: null } });
    const failure = await refusal(source('not really docx', DOCX, 'lesson.docx'));

    expect(failure.reason).toBe('service-required');
    expect(failure.message).toBe(
      'DOCX extraction needs a document service, and none is configured. Assign one to the document slot in the model settings or openmaic.yml.',
    );
    expect(mocks.parseWithMinerUCloud).not.toHaveBeenCalled();
  });

  it("refuses a workspace document service's endpoint that fails the endpoint rule", async () => {
    const failure = await refusal(source('%PDF-1.4', 'application/pdf', 'a.pdf'), {
      document: {
        providerId: 'mineru',
        baseUrl: 'https://mineru.example.com',
        managed: false,
        userEndpoint: true,
        origin: 'configuration',
      },
      documentStatus: 'configured',
    } as ExtractionServices);

    expect(failure.reason).toBe('endpoint-refused');
    expect(failure.message).toBe('document endpoint refused');
  });

  it('extracts a self-contained type when the speech assignment is unusable', async () => {
    const runtime = await import('@/lib/server/model-config/runtime');
    runtime.setWorkspaceLayerLoaderForTests(async () => ({
      source: 'workspace',
      config: { providers: { fa: { preset: 'funasr-asr' } }, slots: { asr: 'fa' } },
    }));
    try {
      const { resolveExtractionServices } =
        await import('@/lib/server/material-extraction/services');
      const result = await analyze(
        source('plain notes', 'text/plain', 'notes.txt'),
        await resolveExtractionServices('user:alice'),
      );
      expect(result.text).toContain('plain notes');
    } finally {
      runtime.setWorkspaceLayerLoaderForTests();
    }
  });

  it('refuses media that produced no content', async () => {
    const failure = await refusal(source('x', 'audio/mpeg', 'talk.mp3'));

    expect(failure.reason).toBe('no-content');
    expect(failure.message).toBe(
      'No transcript, keyframes, or synopsis could be extracted from "talk.mp3".',
    );
  });

  it('refuses a type no extractor reads', async () => {
    const failure = await refusal(source('x', 'application/x-echo-probe', 'probe.bin'));

    expect(failure.reason).toBe('unsupported-type');
    expect(failure.message).toBe(
      'No document extractor supports MIME type "application/x-echo-probe" with the requested capabilities',
    );
  });
});

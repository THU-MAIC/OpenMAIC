import { MaterialExtractionError } from '@/lib/server/material-extraction/errors';
import { readSlideNoteParagraphs } from '../../../packages/@openmaic/importer/src/model/Notes';
import { buildPresentation } from '../../../packages/@openmaic/importer/src/model/Presentation';
import {
  parseChildNode,
  type SlideData,
  type SlideNode,
} from '../../../packages/@openmaic/importer/src/model/Slide';
import type {
  TextBody,
  TextParagraph,
} from '../../../packages/@openmaic/importer/src/model/nodes/ShapeNode';
import type { SafeXmlNode } from '../../../packages/@openmaic/importer/src/parser/XmlParser';
import { parseZip } from '../../../packages/@openmaic/importer/src/parser/ZipParser';
import { formatExcelSerialDate } from '../../../packages/@openmaic/importer/src/utils/excelDate';
import { mapRunSymbols } from '../../../packages/@openmaic/importer/src/utils/symbolFonts';
import type { DocumentBlock, DocumentExtractorProvider } from '../types';
import { getDocumentExtractorManifestEntry } from './manifest';

function formattedChartValue(value: string, format: string): string {
  const date = formatExcelSerialDate(value, format);
  if (date !== value || !format || /^(general|0)$/i.test(format)) return date;
  return `${value} (Excel format: ${format})`;
}

function chartPoints(node: SafeXmlNode): Map<number, string> {
  const levels = node.child('multiLvlStrRef').child('multiLvlStrCache').children('lvl');
  const caches = [
    node.child('strRef').child('strCache'),
    node.child('numRef').child('numCache'),
    node.child('strLit'),
    node.child('numLit'),
    ...levels.reverse(),
  ];
  const points = new Map<number, string>();
  for (const cache of caches) {
    const defaultFormat = cache.child('formatCode').text();
    for (const point of cache.children('pt')) {
      const index = point.numAttr('idx');
      const raw = point.child('v').text().trim();
      if (index === undefined || !Number.isSafeInteger(index) || index < 0 || !raw) continue;
      const format = (
        point.attr('formatCode') ??
        point.attr('c:formatCode') ??
        defaultFormat
      ).trim();
      const value = formattedChartValue(raw, format);
      const parent = points.get(index);
      points.set(index, parent ? `${parent} / ${value}` : value);
    }
  }
  return points;
}

function richChartText(node: SafeXmlNode): string[] {
  return node.localName === 't' ? [node.text()] : node.allChildren().flatMap(richChartText);
}

function chartTitle(parent: SafeXmlNode): string {
  const text = parent.child('title').child('tx');
  return (
    richChartText(text.child('rich')).join('').trim() || [...chartPoints(text).values()].join(' ')
  );
}

function plotSeriesText(series: SafeXmlNode[]): string[] {
  return series
    .map((item, seriesIndex) => {
      const name = item.child('tx');
      const seriesName =
        name.child('v').text().trim() ||
        [...chartPoints(name).values()].join(' ') ||
        `Series ${seriesIndex + 1}`;
      const scatter = item.child('yVal').exists();
      const labels = chartPoints(item.child(scatter ? 'xVal' : 'cat'));
      const values = chartPoints(item.child(scatter ? 'yVal' : 'val'));
      const sizes = chartPoints(item.child('bubbleSize'));
      const indices = new Set([...labels.keys(), ...values.keys(), ...sizes.keys()]);
      const rows = [...indices]
        .sort((a, b) => a - b)
        .map((index) => {
          const label = labels.get(index) ?? `Point ${index + 1}`;
          const value = values.get(index);
          const size = sizes.get(index);
          return [label, value, size && `size ${size}`].filter(Boolean).join(' | ');
        });
      return rows.length ? [seriesName, ...rows].join('\n') : '';
    })
    .filter(Boolean);
}

function chartText(root: SafeXmlNode): string[] {
  const chart = root.child('chart');
  const plots = chart.child('plotArea').allChildren();
  const axisTitles = new Map<string, string>();
  for (const axis of plots) {
    const id = axis.child('axId').attr('val');
    const title = chartTitle(axis);
    if (!id || !title) continue;
    const position = axis.child('axPos').attr('val');
    const label =
      position === 'b' || position === 't'
        ? 'Horizontal axis'
        : position === 'l' || position === 'r'
          ? 'Vertical axis'
          : 'Axis';
    axisTitles.set(id, `${label}: ${title}`);
  }

  const descriptions = plots.flatMap((plot) => {
    const series = plotSeriesText(plot.children('ser'));
    if (!series.length) return [];
    // Follow this plot's own axis references so combo charts keep each
    // series with its axes, including series on a secondary axis.
    const titles = plot
      .children('axId')
      .map((axis) => axisTitles.get(axis.attr('val') ?? ''))
      .filter(Boolean);
    return [[...titles, ...series].join('\n\n')];
  });
  return [chartTitle(chart), ...descriptions].filter(Boolean);
}

export const pptxDocumentExtractorProvider: DocumentExtractorProvider = {
  ...getDocumentExtractorManifestEntry('local-pptx')!,
  async extract({ buffer, fileName, fileSize, mimeType, config }) {
    config.signal?.throwIfAborted();
    const bytes = buffer.buffer.slice(
      buffer.byteOffset,
      buffer.byteOffset + buffer.byteLength,
    ) as ArrayBuffer;
    const files = await parseZip(bytes, {}, { textOnly: true });
    config.signal?.throwIfAborted();
    if (!files.presentation || !files.presentationRels) {
      throw new Error('The file is missing the required PPTX presentation parts.');
    }
    const presentation = buildPresentation(files);
    const { ommlToLatexJs } =
      await import('../../../packages/@openmaic/importer/src/utils/ommlToLatex');

    function mathText(omml: string, delimiter: '$' | '$$'): string {
      const latex = ommlToLatexJs(omml);
      return latex ? `${delimiter}${latex}${delimiter}` : '[Equation could not be extracted]';
    }

    function paragraphText({ runs, properties }: TextParagraph): string {
      const defaultBaseline = properties?.child('defRPr').numAttr('baseline') ?? 0;
      const segments: { marker: string; text: string }[] = [];
      for (const run of runs) {
        const text = run.ommlXml
          ? mathText(run.ommlXml, '$')
          : mapRunSymbols(run.text, run.properties);
        if (!text) continue;

        const baseline = run.properties?.numAttr('baseline') ?? defaultBaseline;
        let marker = '';
        if (!run.ommlXml && text !== '\n' && Number.isFinite(baseline)) {
          marker = baseline > 0 ? '^' : baseline < 0 ? '_' : '';
        }
        // A script can span several runs when its font or emphasis changes.
        const previous = segments.at(-1);
        if (previous?.marker === marker) previous.text += text;
        else segments.push({ marker, text });
      }

      return segments
        .map(({ marker, text }) =>
          marker
            ? text.replace(
                /\S(?:[\s\S]*\S)?/,
                (script) => marker + '{' + script.replace(/[\\{}]/g, '\\$&') + '}',
              )
            : text,
        )
        .join('')
        .trim();
    }

    function bodyText(body: TextBody | undefined): string[] {
      return (body?.paragraphs ?? []).map(paragraphText).filter(Boolean);
    }

    function nodeText(node: SlideNode, slide: SlideData): string[] {
      switch (node.nodeType) {
        case 'shape':
          return bodyText(node.textBody);
        case 'table':
          return node.rows
            .map((row) => row.cells.map((cell) => bodyText(cell.textBody).join(' ')))
            .filter((cells) => cells.some(Boolean))
            .map((cells) => cells.join(' | '));
        case 'math':
          return (node.ommlXmls ?? [node.ommlXml])
            .filter(Boolean)
            .map((omml) => mathText(omml, '$$'));
        case 'group':
          return node.children.flatMap((child) => {
            const parsed = parseChildNode(
              child,
              slide.rels,
              slide.slidePath,
              files.diagramDrawings,
            );
            return parsed ? nodeText(parsed, slide) : [];
          });
        case 'chart': {
          const chart = presentation.charts.get(node.chartPath);
          return chart ? chartText(chart) : [];
        }
        case 'picture':
          return [];
      }
    }

    const blocks: DocumentBlock[] = [];
    for (const slide of presentation.slides) {
      config.signal?.throwIfAborted();
      const text = slide.nodes.flatMap((node) => nodeText(node, slide));
      const notes = readSlideNoteParagraphs(slide, files).join('\n').trim();
      if (notes) text.push(`Speaker notes:\n${notes}`);
      if (!text.length) continue;
      const pageNumber = slide.index + 1;
      blocks.push({
        id: `slide_${pageNumber}`,
        type: 'markdown',
        pageNumber,
        text: `## Slide ${pageNumber}\n\n${text.join('\n\n')}`,
      });
    }

    if (!blocks.length) {
      throw new MaterialExtractionError(
        'No editable text or speaker notes were found in this PPTX. For image-only slides, configure a document service that supports PPTX OCR.',
        false,
        { reasonCode: 'pptx_no_text' },
      );
    }

    return {
      metadata: {
        providerId: 'local-pptx',
        fileName,
        fileSize: fileSize ?? buffer.length,
        mimeType,
        pageCount: presentation.slides.length,
      },
      blocks,
      assets: [],
    };
  },
};

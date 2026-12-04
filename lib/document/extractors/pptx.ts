import { MaterialSourceRefusedError } from '@/lib/server/material-extraction/errors';
import { readSlideNoteParagraphs } from '../../../packages/@openmaic/importer/src/model/Notes';
import { buildPresentation } from '../../../packages/@openmaic/importer/src/model/Presentation';
import {
  parseChildNode,
  type SlideData,
  type SlideNode,
} from '../../../packages/@openmaic/importer/src/model/Slide';
import type { TextBody } from '../../../packages/@openmaic/importer/src/model/nodes/ShapeNode';
import type { SafeXmlNode } from '../../../packages/@openmaic/importer/src/parser/XmlParser';
import { parseZip } from '../../../packages/@openmaic/importer/src/parser/ZipParser';
import type { DocumentBlock, DocumentExtractorProvider } from '../types';
import { getDocumentExtractorManifestEntry } from './manifest';

function bodyText(body: TextBody | undefined): string[] {
  return (body?.paragraphs ?? [])
    .map((paragraph) =>
      paragraph.runs
        .map((run) => run.text)
        .join('')
        .trim(),
    )
    .filter(Boolean);
}

function chartLabels(node: SafeXmlNode): string[] {
  if (node.localName === 't') return [node.text().trim()].filter(Boolean);
  if (node.localName === 'strCache' || node.localName === 'strLit') {
    return node
      .children('pt')
      .map((point) => point.child('v').text().trim())
      .filter(Boolean);
  }
  return node.allChildren().flatMap(chartLabels);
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
          return [node.plainText.trim()].filter(Boolean);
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
          return chart ? chartLabels(chart) : [];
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
      throw new MaterialSourceRefusedError(
        'No editable text or speaker notes were found in this PPTX. For image-only slides, configure a document service that supports PPTX OCR.',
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

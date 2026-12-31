import type { ParsedPdfContent } from '@/lib/types/pdf';
import { getChapterSource, withChapterSource } from './chapter-source';
import type {
  DocumentArtifact,
  DocumentAsset,
  DocumentBlock,
  DocumentExtractorInput,
} from './types';

type LayoutKind = NonNullable<ParsedPdfContent['layout']>[number]['type'];

const VALID_LAYOUT_KINDS: ReadonlySet<string> = new Set<LayoutKind>([
  'title',
  'text',
  'image',
  'table',
  'formula',
]);

function extractDataUriMimeType(source: string): string | undefined {
  if (!source.startsWith('data:')) {
    return undefined;
  }
  const commaIdx = source.indexOf(',');
  const descriptor = source.slice(5, commaIdx >= 0 ? commaIdx : undefined);
  const mediaType = descriptor.split(';')[0];
  return mediaType || undefined;
}

function hasParsedPdfShape(candidate: unknown): candidate is ParsedPdfContent {
  if (!candidate || typeof candidate !== 'object') {
    return false;
  }
  const record = candidate as Record<string, unknown>;
  return 'text' in record && Array.isArray(record.images);
}

function normalizeLayoutKind(candidate: unknown): LayoutKind {
  return typeof candidate === 'string' && VALID_LAYOUT_KINDS.has(candidate)
    ? (candidate as LayoutKind)
    : 'text';
}

function collectBlocksFromParsedPdf(parsed: ParsedPdfContent): DocumentBlock[] {
  const blocks: DocumentBlock[] = [];

  if (parsed.text) {
    blocks.push({
      id: 'document-text',
      type: parsed.metadata?.textFormat === 'markdown' ? 'markdown' : 'text',
      text: parsed.text,
    });
  }

  for (const [index, table] of (parsed.tables ?? []).entries()) {
    blocks.push({
      id: `table_${index + 1}`,
      type: 'table',
      text: table.caption,
      pageNumber: table.page,
      metadata: {
        data: table.data,
        caption: table.caption,
      },
    });
  }

  for (const [index, formula] of (parsed.formulas ?? []).entries()) {
    blocks.push({
      id: `formula_${index + 1}`,
      type: 'formula',
      text: formula.latex,
      pageNumber: formula.page,
      bbox: formula.position,
    });
  }

  for (const [index, item] of (parsed.layout ?? []).entries()) {
    blocks.push({
      id: `layout_${index + 1}`,
      type: 'layout',
      text: item.content,
      pageNumber: item.page,
      bbox: item.position,
      metadata: {
        layoutType: item.type,
      },
    });
  }

  return blocks;
}

function collectImageAssetsFromParsedPdf(parsed: ParsedPdfContent): DocumentAsset[] {
  const detailedImages = parsed.metadata?.pdfImages;
  const hasDerivedFlag = Boolean(parsed.metadata?.derivedImages);

  if (detailedImages && detailedImages.length > 0) {
    return detailedImages.map((image) => {
      const assetMetadata: Record<string, unknown> = {};
      if (image.path) {
        assetMetadata.path = image.path;
      }
      if (hasDerivedFlag) {
        assetMetadata.derived = true;
      }

      return {
        id: image.id,
        type: 'image',
        mimeType: extractDataUriMimeType(image.src),
        data: image.src,
        pageNumber: image.pageNumber,
        description: image.description,
        width: image.width,
        height: image.height,
        ...(Object.keys(assetMetadata).length > 0 ? { metadata: assetMetadata } : {}),
      };
    });
  }

  return parsed.images.map((src, index) => ({
    id: `img_${index + 1}`,
    type: 'image',
    mimeType: extractDataUriMimeType(src),
    data: src,
  }));
}

export function parsedPdfToDocumentArtifact(
  parsed: ParsedPdfContent,
  input: DocumentExtractorInput,
): DocumentArtifact {
  const providerId = input.config.providerId;
  const artifact: DocumentArtifact = {
    metadata: {
      fileName: input.fileName ?? parsed.metadata?.fileName,
      fileSize: input.fileSize ?? parsed.metadata?.fileSize,
      mimeType: input.mimeType,
      pageCount: parsed.metadata?.pageCount,
      providerId,
      processingTime: parsed.metadata?.processingTime,
    },
    blocks: collectBlocksFromParsedPdf(parsed),
    assets: collectImageAssetsFromParsedPdf(parsed),
    diagnostics: (parsed.diagnostics ?? []).map((entry) => ({
      severity: entry.severity,
      message: entry.message,
      providerId,
    })),
    providerRaw: parsed,
  };

  const chapterSource = providerId === 'mineru' ? getChapterSource(parsed) : undefined;
  return withChapterSource(artifact, chapterSource);
}

export function documentArtifactToParsedPdfContent(artifact: DocumentArtifact): ParsedPdfContent {
  const rawParsed = hasParsedPdfShape(artifact.providerRaw) ? artifact.providerRaw : undefined;
  const rawMeta = rawParsed?.metadata;

  const textParts: string[] = [];
  const tables: NonNullable<ParsedPdfContent['tables']> = [];
  const formulas: NonNullable<ParsedPdfContent['formulas']> = [];
  const layout: NonNullable<ParsedPdfContent['layout']> = [];

  for (const block of artifact.blocks) {
    if ((block.type === 'text' || block.type === 'markdown') && block.text) {
      textParts.push(block.text);
    } else if (block.type === 'table') {
      tables.push({
        page: block.pageNumber ?? 0,
        data: Array.isArray(block.metadata?.data) ? (block.metadata.data as string[][]) : [],
        caption: typeof block.metadata?.caption === 'string' ? block.metadata.caption : block.text,
      });
    } else if (block.type === 'formula' && block.text) {
      formulas.push({
        page: block.pageNumber ?? 0,
        latex: block.text,
        position: block.bbox,
      });
    } else if (block.type === 'layout') {
      layout.push({
        page: block.pageNumber ?? 0,
        type: normalizeLayoutKind(block.metadata?.layoutType),
        content: block.text ?? '',
        position: block.bbox,
      });
    }
  }

  const imageAssets = artifact.assets.filter(
    (asset): asset is DocumentAsset & { data: string } =>
      asset.type === 'image' && typeof asset.data === 'string',
  );
  const images = imageAssets.map((asset) => asset.data);
  const imageMapping: Record<string, string> = {};
  const pdfImages: NonNullable<NonNullable<ParsedPdfContent['metadata']>['pdfImages']> = [];

  for (const asset of imageAssets) {
    imageMapping[asset.id] = asset.data;
    pdfImages.push({
      id: asset.id,
      src: asset.data,
      pageNumber: asset.pageNumber ?? 0,
      description: asset.description,
      width: asset.width,
      height: asset.height,
    });
  }

  const sourceDiagnostics = artifact.diagnostics?.length
    ? artifact.diagnostics
    : rawParsed?.diagnostics;

  const result: ParsedPdfContent = {
    text: textParts.join('\n\n'),
    images,
    ...(tables.length > 0 ? { tables } : {}),
    ...(formulas.length > 0 ? { formulas } : {}),
    ...(layout.length > 0 ? { layout } : {}),
    ...(sourceDiagnostics?.length
      ? {
          diagnostics: sourceDiagnostics.map(({ severity, message }) => ({ severity, message })),
        }
      : {}),
    metadata: {
      ...rawMeta,
      fileName: artifact.metadata.fileName,
      fileSize: artifact.metadata.fileSize,
      pageCount: artifact.metadata.pageCount ?? rawMeta?.pageCount ?? 0,
      parser: rawMeta?.parser,
      processingTime: artifact.metadata.processingTime ?? rawMeta?.processingTime,
      imageMapping,
      pdfImages,
    },
  };

  return withChapterSource(result, getChapterSource(artifact));
}

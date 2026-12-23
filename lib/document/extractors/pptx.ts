import { parsePptxLocally } from '../local-parser/run';
import type { DocumentExtractorProvider } from '../types';
import { getDocumentExtractorManifestEntry } from './manifest';

export const pptxDocumentExtractorProvider: DocumentExtractorProvider = {
  ...getDocumentExtractorManifestEntry('local-pptx')!,
  async extract({ buffer, fileName, fileSize, mimeType, config }) {
    const { pageCount, blocks } = await parsePptxLocally(buffer, config.signal);
    return {
      metadata: {
        providerId: 'local-pptx',
        fileName,
        fileSize: fileSize ?? buffer.length,
        mimeType,
        pageCount,
      },
      blocks,
      assets: [],
    };
  },
};

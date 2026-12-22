import { assembleStandaloneHtmlParts, type StandaloneHtmlInput } from './assemble.js';
import { StandaloneHtmlTooLargeError } from './limits.js';
import { buildStoredZip, isSafeArchivePath, STORED_ZIP_MAX_BYTES } from './stored-zip.js';

export const STANDALONE_HTML_EXTENSION = '.html';
export const STANDALONE_ZIP_EXTENSION = '.zip';

/** The page inside the ZIP variant; its media sits next to it under the payload keys. */
export const STANDALONE_ZIP_PAGE_NAME = 'classroom.html';
export const STANDALONE_ZIP_README_NAME = 'README.txt';
/** Folder of the slide images and video posters the ZIP variant ships as files. */
export const STANDALONE_ZIP_IMAGE_DIR = 'images';

/**
 * English instructions shipped in every ZIP's README (after the UI locale's
 * own, when that is not English). Mirrors `export.htmlZipReadme` in en-US.
 */
export const STANDALONE_ZIP_README_EN =
  'Extract this whole ZIP file first, then open classroom.html in a web browser. Keep the folders (images, audio, media) next to classroom.html: the page shows its images and plays its narration and video from them. Opened from inside the ZIP without extracting, the page cannot find them.';

/** Assemble prepared classroom data and supplied player assets as one HTML file. */
export function exportStandaloneHtml(input: StandaloneHtmlInput): Blob {
  return new Blob(assembleStandaloneHtmlParts(input), { type: 'text/html;charset=utf-8' });
}

export interface StandaloneLinkedFile {
  path: string;
  blob: Blob;
  /**
   * Bytes the single file spends on this image where the ZIP names its path:
   * the `data:` URI as escaped in the manifest. Derived from the Blob when
   * absent (the form {@link blobToDataUri} writes).
   */
  inlineBytes?: number;
}

export interface StandalonePlaybackPayload {
  key: string;
  mimeType: string;
  blob: Blob;
}

/** Relative URL of a payload key (an archive path such as `media/clip.mp4`). */
export function linkedMediaSrc(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

/** README of the ZIP variant: the UI locale's text, then the English one. */
export function standaloneZipReadme(localized?: string): string {
  const texts = [localized?.trim(), STANDALONE_ZIP_README_EN].filter(
    (text, index, all): text is string => !!text && all.indexOf(text) === index,
  );
  // A BOM and CRLF line ends, so every text editor (Windows Notepad included)
  // shows the text as UTF-8 with its paragraphs.
  return `\uFEFF${texts.join('\r\n\r\n')}\r\n`;
}

/** The document of an export, before its playback media is attached. */
export type StandalonePage = Omit<
  StandaloneHtmlInput,
  'embeddedMedia' | 'linkedMedia' | 'linkedFiles'
>;

export interface StandaloneZipContent {
  /** Playback media: listed in the page's media table and stored at its key. */
  payloads: readonly StandalonePlaybackPayload[];
  /** Other files the manifest names by relative path (slide images, posters). */
  files?: readonly StandaloneLinkedFile[];
}

/**
 * The ZIP variant: `classroom.html` (the player and manifest; images, posters
 * and playback media referenced by relative path), each file at its path, and
 * a README. Files are stored as is, and the archive Blob references their
 * Blobs, so building it copies no media.
 *
 * Interactive pages keep their own media inline: they run in sandboxed
 * opaque-origin frames, which Chromium and Firefox do not let load files from
 * disk. So the page itself can still be large; above `maxPageBytes` it is
 * refused ({@link StandaloneHtmlTooLargeError} of kind `page`).
 */
export async function buildStandaloneZip(
  page: StandalonePage,
  content: StandaloneZipContent,
  options: { zipReadme?: string; zipDate?: Date; maxPageBytes?: number } = {},
): Promise<Blob> {
  const { payloads, files = [] } = content;
  const entries = [
    ...files.map(({ path, blob }) => ({ path, blob })),
    ...payloads.map(({ key, blob }) => ({ path: key, blob })),
  ];
  const taken = new Set([STANDALONE_ZIP_PAGE_NAME, STANDALONE_ZIP_README_NAME]);
  for (const { path } of entries) {
    if (!isSafeArchivePath(path) || taken.has(path)) {
      throw new Error(`Standalone ZIP: unusable file path ${JSON.stringify(path)}`);
    }
    taken.add(path);
  }
  const html = exportStandaloneHtml({
    ...page,
    linkedFiles: true,
    linkedMedia: payloads.map(({ key, mimeType }) => ({
      key,
      mimeType,
      src: linkedMediaSrc(key),
    })),
  });
  if (options.maxPageBytes !== undefined && html.size > options.maxPageBytes) {
    throw new StandaloneHtmlTooLargeError(html.size, 'page');
  }
  const readme = standaloneZipReadme(options.zipReadme);
  // Checked before any CRC is computed. Headers add well under 1 KB per entry.
  const contentBytes =
    html.size +
    new Blob([readme]).size +
    entries.reduce((sum, { blob }) => sum + blob.size, 0) +
    (entries.length + 2) * 1024;
  if (contentBytes > STORED_ZIP_MAX_BYTES) {
    throw new StandaloneHtmlTooLargeError(contentBytes, 'archive');
  }
  return buildStoredZip(
    [
      { path: STANDALONE_ZIP_PAGE_NAME, data: html },
      { path: STANDALONE_ZIP_README_NAME, data: readme },
      ...entries.map(({ path, blob }) => ({ path, data: blob })),
    ],
    { date: options.zipDate },
  );
}

/** The media of a course as files: known by size and type first, read when wanted. */
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { DownloadByteBudget } from '@/lib/server/bounded-download';
import { classroomMediaAt } from '@/lib/server/classroom-media-files';

import { courseAssets } from './assets';
import type { ExportContext } from './runner';
import { publicFiles } from './public-files';

export interface CourseFile {
  bytes: number;
  mime: string;
  read(): Promise<Uint8Array<ArrayBuffer>>;
  stream?(signal: AbortSignal): AsyncIterable<Uint8Array>;
}

export async function* fileParts(file: CourseFile, signal: AbortSignal) {
  signal.throwIfAborted();
  if (file.stream) yield* file.stream(signal);
  else yield await file.read();
}

// The course already contains this base64 string. Decode inline media at
// four-character boundaries without fetching the entire data URL.
export function inlineFile(ref: string, header: string): CourseFile {
  const start = header.length;
  const step = 1024 * 1024;
  return {
    bytes: Buffer.byteLength(ref.slice(start), 'base64'),
    mime: header.slice(5, header.indexOf(';')),
    read: async () => Buffer.from(ref.slice(start), 'base64'),
    async *stream(signal) {
      for (let i = start; i < ref.length; i += step) {
        signal.throwIfAborted();
        yield Buffer.from(ref.slice(i, i + step), 'base64');
      }
    },
  };
}

export interface CourseFiles {
  /** The file behind a media reference of the course, or null when there is none. */
  find(ref: string): Promise<CourseFile | null>;
  close(): void;
}

/** What a course shows from other sites; its interactive pages have limits of their own. */
const LINKED_MEDIA_LIMITS = {
  fileBytes: 25 * 1024 * 1024,
  totalBytes: 200 * 1024 * 1024,
  fileTimeoutMs: 15_000,
  totalTimeoutMs: 120_000,
  concurrency: 4,
};

const MIME_BY_EXTENSION: Record<string, string> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  mp4: 'video/mp4',
  ogv: 'video/ogg',
  webm: 'video/webm',
};

/** Many sites serve media without its type; then its name says it. */
function mimeOf(url: string, type: string): string {
  if (/^(image|audio|video)\//.test(type)) return type;
  const extension = /\.([a-z0-9]+)$/i.exec(url.split(/[?#]/)[0]!)?.[1]?.toLowerCase();
  return (extension && MIME_BY_EXTENSION[extension]) || type;
}

async function inMemory(response: Response, url: string): Promise<CourseFile | null> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!response.ok || bytes.byteLength === 0) return null;
  const type = response.headers.get('content-type') ?? '';
  return { bytes: bytes.byteLength, mime: mimeOf(url, type), read: async () => bytes };
}

export async function courseFiles({
  ownerId,
  signal,
  options,
}: ExportContext): Promise<CourseFiles> {
  const assets = await courseAssets(ownerId);
  const budget = new DownloadByteBudget(LINKED_MEDIA_LIMITS.totalBytes);
  const linked = publicFiles(ownerId, signal, LINKED_MEDIA_LIMITS, budget);

  async function look(ref: string): Promise<CourseFile | null> {
    if (/^data:/i.test(ref)) return inMemory(await fetch(ref), '');
    const own = await classroomMediaAt(ref, ownerId);
    if (own) {
      // Formats that buffer local narration share the download budget.
      const buffersAudio = options.format === 'html' || options.format === 'course-package';
      const audio = own.contentType.startsWith('audio/') || ref.includes('/audio/');
      if (audio && buffersAudio && !budget.consume(own.size)) return null;
      const read = async () => new Uint8Array(await readFile(own.path));
      const stream = (signal: AbortSignal) => createReadStream(own.path, { signal });
      return own.size > 0 ? { bytes: own.size, mime: own.contentType, read, stream } : null;
    }
    if (/^https?:/i.test(ref)) return inMemory(await linked.fetch(ref), ref);
    if (ref.startsWith('/api/classroom-media/')) return null;
    const asset = await assets.identify(ref);
    if (!asset || asset.bytes === 0) return null;
    return {
      ...asset,
      async read() {
        const bytes = await assets.read(ref);
        // It was there a moment ago: the next attempt makes the file without it.
        if (!bytes) throw new Error(`The asset ${ref} is gone`);
        return bytes as Uint8Array<ArrayBuffer>;
      },
    };
  }

  const found = new Map<string, Promise<CourseFile | null>>();
  return {
    find(ref) {
      let file = found.get(ref);
      if (!file) {
        file = look(ref).catch((error: unknown) => {
          // An address that cannot be read is media that is missing.
          signal.throwIfAborted();
          if (/^(https?|data):/i.test(ref)) return null;
          throw error;
        });
        found.set(ref, file);
      }
      return file;
    },
    close: () => linked.close(),
  };
}

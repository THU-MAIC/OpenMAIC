/**
 * Parse a PDF or PPTX file in a process of its own (`./process.ts`).
 *
 * Parsing is work the server must not do itself: it holds the JavaScript
 * thread for as long as it takes, and one file can need more memory than the
 * server has. A process can be ended at any moment and gives back all it used,
 * which a worker thread cannot: a thread that decodes images stays under its
 * heap limit while the images fill the memory beside it.
 *
 * One process per file, started for it and gone after it. It gets the file
 * through a directory only this user can read, no database, no keys and none
 * of the server's environment but what {@link PASSED_ENV} lists. A file that
 * needs too much memory or time fails alone, with `too_complex`, and is not
 * tried again; a process that ends for no known reason is worth another try.
 */
import { spawn } from 'node:child_process';
import {
  access,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Slide } from '@openmaic/dsl';

import { slideMediaReferenceSlots } from '@/lib/media/slide-media-slots';
import { MaterialExtractionError } from '@/lib/server/material-extraction/errors';
import type { ParsedPdfContent } from '@/lib/types/pdf';
import { MAX_DOCUMENT_IMAGES } from '../extractors/images';
import type { DocumentBlock } from '../types';
import {
  LOCAL_PARSE_FILES,
  type LocalParseJob,
  type LocalParseReport,
  type LocalParseResult,
} from './protocol';

/** Built by `scripts/build-local-parser.mjs`; every way to start the server starts it here. */
const processFile = () => join(process.cwd(), 'lib/document/local-parser/dist/process.mjs');

/** What the process needs of the server's environment: finding libraries, and how to log. */
const PASSED_ENV = [
  'PATH',
  'LD_LIBRARY_PATH',
  'SystemRoot',
  'TZ',
  'NODE_ENV',
  'LOG_LEVEL',
  'LOG_FORMAT',
];

interface Limits {
  heapMb: number;
  memoryMb: number;
  timeoutMs: number;
  concurrency: number;
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function limits(): Limits {
  return {
    heapMb: positiveIntegerEnv('OPENMAIC_LOCAL_PARSER_HEAP_MB', 1024),
    memoryMb: positiveIntegerEnv('OPENMAIC_LOCAL_PARSER_MEMORY_MB', 1536),
    timeoutMs: positiveIntegerEnv('OPENMAIC_LOCAL_PARSER_TIMEOUT_SECONDS', 300) * 1000,
    concurrency: positiveIntegerEnv('OPENMAIC_LOCAL_PARSER_CONCURRENCY', 1),
  };
}

// On globalThis: one for the process, whichever copy of this module asks.
const QUEUE_KEY = Symbol.for('openmaic.local-parser.queue');
interface Queue {
  running: number;
  waiting: Array<() => void>;
  /** The directories in use. */
  directories: Set<string>;
}
const queue = ((globalThis as { [QUEUE_KEY]?: Queue })[QUEUE_KEY] ??= {
  running: 0,
  waiting: [],
  directories: new Set(),
});

interface Caller {
  signal?: AbortSignal;
  /** Told `true` when the file has to wait for its turn, and `false` when that comes. */
  onWaiting?: (waiting: boolean) => void;
}

/** Wait for a turn, in order; the wait ends with `signal`. */
async function takeTurn(concurrency: number, { signal, onWaiting }: Caller): Promise<void> {
  if (queue.running < concurrency) {
    queue.running += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const turn = () => {
      signal?.removeEventListener('abort', leave);
      resolve();
    };
    const leave = () => {
      queue.waiting.splice(queue.waiting.indexOf(turn), 1);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', leave, { once: true });
    queue.waiting.push(turn);
    onWaiting?.(true);
  });
  onWaiting?.(false);
}

function endTurn(): void {
  // The turn passes on, or ends.
  const next = queue.waiting.shift();
  if (next) next();
  else queue.running -= 1;
}

function tooComplex(message: string): MaterialExtractionError {
  return new MaterialExtractionError(message, false, { reasonCode: 'too_complex' });
}

/** Run the process on a prepared directory, to its end. Throws unless it left a report. */
async function runProcess(directory: string, limit: Limits, signal?: AbortSignal): Promise<void> {
  await access(processFile()).catch(() => {
    throw new Error('The document parser is not built: run pnpm build:local-parser');
  });
  signal?.throwIfAborted();
  const env: Record<string, string> = {};
  for (const name of PASSED_ENV) if (process.env[name]) env[name] = process.env[name];
  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${limit.heapMb}`, processFile(), directory, String(limit.memoryMb)],
    // Its standard input stays open as long as this process lives: when it
    // closes, the process ends itself. What it logs is the server's log.
    { env: env as NodeJS.ProcessEnv, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true },
  );
  child.stdin.on('error', () => {});
  let timedOut = false;
  const kill = () => void child.kill('SIGKILL');
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, limit.timeoutMs);
  signal?.addEventListener('abort', kill, { once: true });
  let end: { code: number | null; signal: NodeJS.Signals | null };
  try {
    end = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, exitSignal) => resolve({ code, signal: exitSignal }));
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', kill);
  }
  signal?.throwIfAborted();
  const left = async (name: 'report' | 'overMemory') =>
    stat(join(directory, LOCAL_PARSE_FILES[name])).then(
      () => true,
      () => false,
    );
  if (await left('report')) return;
  if (timedOut) {
    throw tooComplex(`Parsing this file did not finish within ${limit.timeoutMs / 1000} s`);
  }
  // V8 aborts the process when its heap is full.
  if ((await left('overMemory')) || end.signal === 'SIGABRT' || end.code === 134) {
    throw tooComplex(`Parsing this file needs more than ${limit.memoryMb} MB of memory`);
  }
  throw new MaterialExtractionError(
    `The parser process ended unexpectedly (${end.signal ?? `exit code ${end.code}`})`,
    true,
  );
}

const DIRECTORY_PREFIX = 'openmaic-parse-';

interface LocalParseOutput extends Omit<LocalParseResult, 'images' | 'texts' | 'media'> {
  texts: Array<{ pageNumber?: number; text: string }>;
  images: Array<{ pageNumber: number; width: number; height: number; src: string }>;
  /** The whole output file, for a cut PDF. */
  pdf?: Buffer;
}

const outputFile = (directory: string) => join(directory, LOCAL_PARSE_FILES.output);

/** The parser ran and could not read the file, which it would not another time either. */
export class UnreadableFileError extends Error {}

async function readReport(directory: string): Promise<LocalParseResult> {
  const report = JSON.parse(
    await readFile(join(directory, LOCAL_PARSE_FILES.report), 'utf8'),
  ) as LocalParseReport;
  if (!report.ok) {
    const { name, message, reasonCode } = report.error;
    if (reasonCode) throw new MaterialExtractionError(message, false, { reasonCode });
    throw Object.assign(new UnreadableFileError(message), { name });
  }
  return report.result;
}

/** Part of the output file: read in pieces, so the server answers others in between. */
async function readPiece(file: FileHandle, start: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  for (let at = 0; at < length; ) {
    const { bytesRead } = await file.read(buffer, at, length - at, start + at);
    if (bytesRead === 0) throw new Error('The parser output is incomplete');
    at += bytesRead;
  }
  return buffer;
}

async function readOutput(directory: string): Promise<LocalParseOutput> {
  const { images, texts, media: _media, ...result } = await readReport(directory);
  if (result.cut) {
    return { ...result, images: [], texts: [], pdf: await readFile(outputFile(directory)) };
  }
  const file = await open(outputFile(directory), 'r');
  try {
    let at = 0;
    const read = async (bytes: number) => {
      const piece = await readPiece(file, at, bytes);
      at += bytes;
      return piece;
    };
    const output: LocalParseOutput = { ...result, images: [], texts: [] };
    for (const { bytes, ...image } of images) {
      output.images.push({ ...image, src: (await read(bytes)).toString('latin1') });
    }
    for (const { bytes, ...text } of texts) {
      output.texts.push({ ...text, text: (await read(bytes)).toString('utf8') });
    }
    return output;
  } finally {
    await file.close();
  }
}

/** Parse a file; `read` takes what the process left in the directory, which is then deleted. */
async function runLocalParser<T>(
  job: LocalParseJob,
  input: Uint8Array,
  caller: Caller,
  read: (directory: string) => Promise<T>,
): Promise<T> {
  const { signal } = caller;
  signal?.throwIfAborted();
  const limit = limits();
  await takeTurn(limit.concurrency, caller);
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), `${DIRECTORY_PREFIX}${hostname()}-${process.pid}-`));
    queue.directories.add(directory);
    await writeFile(join(directory, LOCAL_PARSE_FILES.input), input, { mode: 0o600 });
    await writeFile(join(directory, LOCAL_PARSE_FILES.job), JSON.stringify(job), { mode: 0o600 });
    await runProcess(directory, limit, signal);
    return await read(directory);
  } finally {
    if (directory) {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
      queue.directories.delete(directory);
    }
    endTurn();
  }
}

/** A PDF's text and images; `derivedImages` answers them as the WebP files a material keeps. */
export async function parsePdfLocally(
  pdf: Buffer,
  options: { textOnly?: boolean; derivedImages?: boolean } & Caller = {},
): Promise<ParsedPdfContent> {
  const { textOnly = false, derivedImages = false, ...caller } = options;
  const parsed = await runLocalParser(
    { kind: 'pdf', textOnly, derivedImages },
    pdf,
    caller,
    readOutput,
  );
  const pdfImages = parsed.images.map(({ src, pageNumber, width, height }, index) => ({
    id: `img_${index + 1}`,
    src,
    pageNumber,
    width,
    height,
  }));
  return {
    text: parsed.texts[0]?.text ?? '',
    images: pdfImages.map(({ src }) => src),
    ...(derivedImages && parsed.imagesSkipped > 0
      ? {
          diagnostics: [
            {
              severity: 'warning' as const,
              message: `${parsed.imagesSkipped} document image(s) not kept (limit ${MAX_DOCUMENT_IMAGES}, or unreadable)`,
            },
          ],
        }
      : {}),
    metadata: {
      pageCount: parsed.pageCount,
      parser: 'unpdf',
      imageMapping: Object.fromEntries(pdfImages.map(({ id, src }) => [id, src])),
      pdfImages,
      ...(derivedImages ? { derivedImages } : {}),
    },
  };
}

/** A presentation's text, one block per slide that has any. */
export async function parsePptxLocally(
  pptx: Buffer,
  { signal, onWaiting }: Caller = {},
): Promise<{ pageCount: number; blocks: DocumentBlock[] }> {
  const { pageCount, texts } = await runLocalParser(
    { kind: 'pptx' },
    pptx,
    { signal, onWaiting },
    readOutput,
  );
  return {
    pageCount,
    blocks: texts.map(({ pageNumber, text }) => ({
      id: `slide_${pageNumber}`,
      type: 'markdown',
      pageNumber,
      text,
    })),
  };
}

/**
 * The most media the slides may hold as data URLs. A browser saves a course in
 * one request of at most 32 MiB, and base64 takes a third more than the bytes.
 */
export const MAX_EMBEDDED_MEDIA_BYTES = 20 * 1024 * 1024;

export interface SlideMedia {
  kind: 'image' | 'audio' | 'video';
  mimeType: string;
  bytes: Uint8Array;
}

/**
 * A presentation's first `maxSlides` slides in the course format, with their
 * layout. `storeMedia` gets their pictures, sounds and videos, each once and
 * one after the other, and answers what the slides refer to it by. With
 * `refuseMore`, a longer presentation is refused before any of it is stored.
 *
 * Two things stay in the slides as data URLs: media where a course does not
 * look for stored media, such as the picture a shape is filled with, and an
 * SVG file, which the asset routes serve as a download: no browser shows it
 * without its type.
 */
export async function importPptxLocally(
  pptx: Uint8Array,
  {
    maxSlides,
    refuseMore = false,
    storeMedia,
    ...caller
  }: {
    maxSlides: number;
    refuseMore?: boolean;
    storeMedia: (media: SlideMedia) => Promise<string>;
  } & Caller,
): Promise<{ pageCount: number; slides: Slide[] }> {
  return runLocalParser({ kind: 'pptx-slides' }, pptx, caller, async (directory) => {
    const { pageCount, media, texts } = await readReport(directory);
    if (refuseMore && pageCount > maxSlides) {
      throw tooComplex(`This file has ${pageCount} slides, more than ${maxSlides}`);
    }
    const file = await open(outputFile(directory), 'r');
    try {
      let at = 0;
      const files = new Map(
        media.map(({ ref, mimeType, bytes }) => {
          const start = at;
          at += bytes;
          return [ref, { mimeType, bytes, read: () => readPiece(file, start, bytes) }];
        }),
      );
      const stored = new Map<string, string>();
      let embedded = 0;
      /** `value` with the references that are left in it replaced by data URLs. */
      const embed = async (value: unknown): Promise<unknown> => {
        if (value && typeof value === 'object') {
          const parent = value as Record<string, unknown>;
          for (const key of Object.keys(parent)) parent[key] = await embed(parent[key]);
        }
        const found = typeof value === 'string' && files.get(value);
        if (!found) return value;
        embedded += found.bytes;
        if (embedded > MAX_EMBEDDED_MEDIA_BYTES) {
          throw tooComplex(
            `The pictures that shapes of this file are filled with take more than ${MAX_EMBEDDED_MEDIA_BYTES / 1024 / 1024} MB; split the file`,
          );
        }
        return `data:${found.mimeType};base64,${(await found.read()).toString('base64')}`;
      };
      const slides: Slide[] = [];
      for (const { bytes } of texts.slice(0, maxSlides)) {
        const slide = JSON.parse((await readPiece(file, at, bytes)).toString('utf8')) as Slide;
        at += bytes;
        for (const slot of slideMediaReferenceSlots(slide)) {
          const ref = slot.read() ?? '';
          const found = files.get(ref);
          if (!found) continue;
          const kind =
            slot.kind === 'video-src' ? 'video' : slot.kind === 'audio-src' ? 'audio' : 'image';
          if (kind === 'image' && found.mimeType === 'image/svg+xml') continue;
          if (!stored.has(ref)) {
            caller.signal?.throwIfAborted();
            const { mimeType } = found;
            stored.set(ref, await storeMedia({ kind, mimeType, bytes: await found.read() }));
          }
          slot.write(stored.get(ref));
        }
        slides.push((await embed(slide)) as Slide);
      }
      return { pageCount, slides };
    } finally {
      await file.close();
    }
  });
}

/** The first `maxPages` pages of a PDF, or null when it has no more than that. */
export async function cutPdfPages(
  pdf: Buffer,
  maxPages: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  const { pdf: cut } = await runLocalParser(
    { kind: 'pdf-first-pages', maxPages },
    pdf,
    { signal },
    readOutput,
  );
  return cut ?? null;
}

/** Older than any parse can be. */
const LEFTOVER_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Delete the directories a server that was killed left behind, called as the
 * server starts: those of this host whose process is gone (or had the id this
 * process has now), and any that are older than a parse can be.
 */
export async function removeLeftoverParseDirectories(root = tmpdir()): Promise<number> {
  const own = `${DIRECTORY_PREFIX}${hostname()}-`;
  let removed = 0;
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const path = join(root, name);
    if (!name.startsWith(DIRECTORY_PREFIX) || queue.directories.has(path)) continue;
    try {
      const info = await stat(path);
      if (process.getuid && info.uid !== process.getuid()) continue;
      const pid = name.startsWith(own) ? Number(name.slice(own.length).split('-')[0]) : NaN;
      const abandoned = Number.isInteger(pid) && (pid === process.pid || !isRunning(pid));
      if (!abandoned && Date.now() - info.mtimeMs < LEFTOVER_AGE_MS) continue;
      await rm(path, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Gone already, or not ours to delete.
    }
  }
  return removed;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

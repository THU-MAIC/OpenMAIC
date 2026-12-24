/**
 * The parser process: reads one file, writes what it holds, ends. Started by
 * `./run.ts`; bundled into `dist/process.mjs` by
 * `scripts/build-local-parser.mjs`.
 *
 *     node process.mjs <directory> <memory limit in MB>
 *
 * Parsing can hold this process's only JavaScript thread for minutes, so a
 * second thread watches over it: it ends the process when the server at the
 * other end of its standard input is gone, or when it takes more memory than
 * it may. Memory is read here rather than by the server, so it is the same on
 * every system, and a busy server delays nothing. A heap limit alone is not
 * enough: decoded images are outside the JavaScript heap.
 */
import { openSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { setPriority } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { MaterialExtractionError } from '@/lib/server/material-extraction/errors';
import { firstPdfPages, parsePdf, type ParsedPdfImage } from './pdf';
import { parsePptx } from './pptx';
import { importSlides } from './slides';
import {
  LOCAL_PARSE_FILES,
  MAX_LOCAL_PARSE_OUTPUT_BYTES,
  MAX_LOCAL_PARSE_TEXT_BYTES,
  type LocalParseImage,
  type LocalParseJob,
  type LocalParseMedia,
  type LocalParseReport,
  type LocalParseResult,
  type LocalParseText,
} from './protocol';

const WATCH = `
const { parentPort, workerData } = require('node:worker_threads');
const { writeFileSync } = require('node:fs');
const { Socket } = require('node:net');
const end = () => process.kill(process.pid, 'SIGKILL');
new Socket({ fd: 0 }).on('error', end).on('close', end).resume();
setInterval(() => {
  if (process.memoryUsage.rss() <= workerData.maxBytes) return;
  try { writeFileSync(workerData.overMemory, ''); } finally { end(); }
}, 50);
parentPort.postMessage('watching');
`;

/** What the PDF parser throws for a damaged or password-protected file. */
const UNREADABLE = new Set(['InvalidPDFException', 'PasswordException', 'FormatError']);

const directory = process.argv[2]!;
const file = (name: keyof typeof LOCAL_PARSE_FILES) => join(directory, LOCAL_PARSE_FILES[name]);

async function watch(maxBytes: number): Promise<void> {
  const watcher = new Worker(WATCH, {
    eval: true,
    workerData: { maxBytes, overMemory: file('overMemory') },
  });
  await new Promise((resolve, reject) => watcher.once('message', resolve).once('error', reject));
}

/** Let other work go first, and on Linux let the system stop this process before the server. */
function yieldToServer(): void {
  try {
    setPriority(10);
  } catch {
    // The priority stays as it is.
  }
  try {
    writeFileSync('/proc/self/oom_score_adj', '1000');
  } catch {
    // Not Linux.
  }
}

function tooLarge(maxBytes: number, what: string): MaterialExtractionError {
  return new MaterialExtractionError(
    `The ${what} of this file take more than ${maxBytes / 1024 / 1024} MB; split the file`,
    false,
    { reasonCode: 'too_complex' },
  );
}

/** Writes the output file piece by piece, up to its limits. */
class Output {
  readonly texts: LocalParseText[] = [];
  readonly images: LocalParseImage[] = [];
  readonly media: LocalParseMedia[] = [];
  private readonly descriptor = openSync(file('output'), 'w', 0o600);
  private size = 0;
  private textSize = 0;

  write(bytes: Uint8Array): number {
    this.size += bytes.byteLength;
    if (this.size > MAX_LOCAL_PARSE_OUTPUT_BYTES)
      throw tooLarge(MAX_LOCAL_PARSE_OUTPUT_BYTES, 'text and media');
    for (let at = 0; at < bytes.byteLength; ) at += writeSync(this.descriptor, bytes, at);
    return bytes.byteLength;
  }

  text(text: string, pageNumber?: number): void {
    const bytes = Buffer.from(text, 'utf8');
    this.textSize += bytes.byteLength;
    if (this.textSize > MAX_LOCAL_PARSE_TEXT_BYTES)
      throw tooLarge(MAX_LOCAL_PARSE_TEXT_BYTES, 'texts');
    this.texts.push({ ...(pageNumber ? { pageNumber } : {}), bytes: this.write(bytes) });
  }

  image({ src, ...image }: ParsedPdfImage): void {
    this.images.push({ ...image, bytes: this.write(Buffer.from(src, 'latin1')) });
  }
}

async function parse(job: LocalParseJob, input: Buffer): Promise<LocalParseResult> {
  const output = new Output();
  let pageCount = 0;
  let imagesSkipped = 0;
  let cut = false;
  if (job.kind === 'pdf') {
    const parsed = await parsePdf(new Uint8Array(input), job, (image) => output.image(image));
    ({ pageCount, imagesSkipped } = parsed);
    output.text(parsed.text);
  } else if (job.kind === 'pptx') {
    const parsed = await parsePptx(input);
    pageCount = parsed.pageCount;
    for (const slide of parsed.slides) output.text(slide.text, slide.pageNumber);
  } else if (job.kind === 'pptx-slides') {
    const slides = await importSlides(input, (media, bytes) => {
      output.media.push({ ...media, bytes: output.write(bytes) });
    });
    pageCount = slides.length;
    slides.forEach((slide, index) => output.text(JSON.stringify(slide), index + 1));
  } else {
    const pages = await firstPdfPages(input, job.maxPages);
    if (pages) output.write(pages);
    cut = pages !== null;
  }
  const { images, media, texts } = output;
  return { pageCount, images, media, imagesSkipped, texts, cut };
}

yieldToServer();
await watch(Number(process.argv[3]) * 1024 * 1024);
let report: LocalParseReport;
try {
  const job = JSON.parse(readFileSync(file('job'), 'utf8')) as LocalParseJob;
  report = { ok: true, result: await parse(job, readFileSync(file('input'))) };
} catch (error) {
  const name = error instanceof Error ? error.name : 'Error';
  const reasonCode =
    error instanceof MaterialExtractionError
      ? error.reasonCode
      : UNREADABLE.has(name)
        ? 'file_unreadable'
        : undefined;
  report = {
    ok: false,
    error: {
      name,
      message: error instanceof Error ? error.message : String(error),
      ...(reasonCode ? { reasonCode } : {}),
    },
  };
}
const written = `${file('report')}.tmp`;
writeFileSync(written, JSON.stringify(report), { mode: 0o600 });
renameSync(written, file('report'));
process.exit(0);

/**
 * PDF and PPTX files are parsed in a process of their own: the server keeps
 * answering, and a file that asks for too much fails alone.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeflate } from 'node:zlib';

import { extractText } from 'unpdf';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { children } = vi.hoisted(() => ({ children: [] as ChildProcess[] }));

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    spawn: vi.fn((...args: Parameters<typeof original.spawn>) => {
      const child = original.spawn(...args);
      children.push(child);
      return child;
    }),
  };
});

import {
  cutPdfPages,
  importPptxLocally,
  parsePdfLocally,
  removeLeftoverParseDirectories,
  type SlideMedia,
} from '@/lib/document/local-parser/run';

import { pdfWithImages, textPdf } from '../helpers/pdf';
import { picture, pptxWithBitmaps, pptxWithFormulas, pptxWithMedia } from '../helpers/pptx';

const PROCESS_FILE = join(process.cwd(), 'lib/document/local-parser/dist/process.mjs');
const TOO_COMPLEX = { reasonCode: 'too_complex', retryable: false };

/** Keeps the parser busy for seconds. */
let longPdf: Buffer;

/** The compressed pixels of one plain image, made in pieces. */
async function plainPixels(width: number, height: number): Promise<string> {
  const deflate = createDeflate({ level: 1 });
  const chunks: Buffer[] = [];
  deflate.on('data', (chunk: Buffer) => chunks.push(chunk));
  const row = Buffer.alloc(width * 3, 200);
  for (let y = 0; y < height; y++) if (!deflate.write(row)) await once(deflate, 'drain');
  deflate.end();
  await once(deflate, 'end');
  return Buffer.concat(chunks).toString('latin1');
}

/** Ask a server in this process for its health while `work` runs; the slowest answer in ms. */
async function slowestHealthCheck(work: Promise<unknown>): Promise<number> {
  const server = createServer((_, response) => response.end('ok')).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  let working = true;
  let slowest = 0;
  const done = work.then(
    () => (working = false),
    () => (working = false),
  );
  while (working) {
    const started = performance.now();
    await new Promise((resolve, reject) =>
      get({ port, host: '127.0.0.1' }, (response) => response.resume().on('end', resolve)).on(
        'error',
        reject,
      ),
    );
    slowest = Math.max(slowest, performance.now() - started);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await done;
  server.close();
  return slowest;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function parseDirectories(): Promise<string[]> {
  const own = `openmaic-parse-${hostname()}-${process.pid}-`;
  return (await readdir(tmpdir())).filter((name) => name.startsWith(own));
}

// Starting processes takes longer on a busy machine than a test gets by default, and
// one slow answer there says nothing about the parser.
describe('the parser process', { timeout: 60_000, retry: 2 }, () => {
  beforeAll(() => {
    longPdf = textPdf(1200, 220);
  });

  beforeEach(() => {
    children.length = 0;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    // Whatever happened, no process and no file stays behind.
    expect(children.every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(
      true,
    );
    expect(await parseDirectories()).toEqual([]);
  });

  it('answers the text and the images of a PDF', async () => {
    const parsed = await parsePdfLocally(
      pdfWithImages([[{ width: 40, height: 30 }], [{ width: 50, height: 20 }]]),
    );

    expect(parsed.text).toContain('Lesson 1');
    expect(parsed.text).toContain('Lesson 2');
    expect(parsed.images).toHaveLength(2);
    expect(parsed.images[0]).toMatch(/^data:image\/png;base64,/);
    expect(parsed.metadata).toMatchObject({
      pageCount: 2,
      parser: 'unpdf',
      pdfImages: [
        { id: 'img_1', pageNumber: 1, width: 40, height: 30 },
        { id: 'img_2', pageNumber: 2, width: 50, height: 20 },
      ],
    });
  });

  it('answers the text unpdf answers', async () => {
    const pdf = textPdf(45, 30);
    const expected = await extractText(new Uint8Array(pdf), { mergePages: true });

    expect((await parsePdfLocally(pdf, { textOnly: true })).text).toBe(expected.text);
  });

  it('says that a damaged file cannot be read', async () => {
    await expect(parsePdfLocally(Buffer.from('not a PDF'))).rejects.toMatchObject({
      name: 'MaterialExtractionError',
      reasonCode: 'file_unreadable',
      retryable: false,
    });
  });

  it('cuts a PDF to its first pages, and leaves a shorter one alone', async () => {
    const pdf = textPdf(3, 1);

    expect(await cutPdfPages(pdf, 3)).toBeNull();
    const cut = await cutPdfPages(pdf, 2);
    expect((await parsePdfLocally(cut!)).metadata?.pageCount).toBe(2);
  });

  it('answers the slides of a PPTX, and each of its media files once', async () => {
    const stored: SlideMedia[] = [];
    const { pageCount, slides } = await importPptxLocally(await pptxWithMedia(), {
      maxSlides: 80,
      storeMedia: async (media) => `asset-${stored.push(media)}`,
    });

    expect(pageCount).toBe(3);
    expect(stored.map(({ kind, mimeType, bytes }) => [kind, mimeType, bytes[0]])).toEqual([
      ['image', 'image/png', 5],
      ['image', 'image/png', 1],
      ['image', 'image/png', 2],
      ['video', 'video/mp4', 3],
      ['image', 'image/png', 4],
    ]);
    for (const { background } of slides) {
      expect(background).toMatchObject({ type: 'image', image: { src: 'asset-1' } });
    }
    const [first, second, third] = slides.map(({ elements }) => elements);
    expect(first).toContainEqual(expect.objectContaining({ type: 'image', src: 'asset-2' }));
    expect(second).toContainEqual(expect.objectContaining({ type: 'image', src: 'asset-3' }));
    expect(third).toContainEqual(
      expect.objectContaining({ type: 'video', src: 'asset-4', poster: 'asset-5', ext: 'mp4' }),
    );
    // A course refers to stored media from neither of these.
    expect(second).toContainEqual(
      expect.objectContaining({
        type: 'shape',
        pattern: `data:image/png;base64,${picture(5).toString('base64')}`,
      }),
    );
    expect(third).toContainEqual(
      expect.objectContaining({
        type: 'image',
        src: expect.stringMatching(/^data:image\/svg\+xml;base64,/),
      }),
    );
    expect(JSON.stringify(slides)).not.toContain('media:');
  });

  it('keeps the formulas of a PPTX, alone and within a line of text', async () => {
    const storeMedia = vi.fn(async () => 'asset');
    const { slides } = await importPptxLocally(await pptxWithFormulas(), {
      maxSlides: 80,
      storeMedia,
    });

    const { elements } = slides[0]!;
    expect(elements.map(({ type }) => type)).toEqual(['latex', 'text']);
    expect(elements[0]).toMatchObject({ latex: expect.stringMatching(/^x\s*=\s*\\sqrt\{y\}$/) });
    expect(elements[1]).toMatchObject({
      content: expect.stringMatching(
        /Ratio [\s\S]*class="katex"[\s\S]*\\frac\{c\}\{d\}[\s\S]* here/,
      ),
    });
    // A formula that cannot be converted would have become a picture.
    expect(storeMedia).not.toHaveBeenCalled();
  });

  it('answers the first slides of a longer PPTX, and stores no media of the others', async () => {
    const storeMedia = vi.fn(async () => 'asset');
    const parsed = await importPptxLocally(await pptxWithBitmaps(3, 100), {
      maxSlides: 2,
      storeMedia,
    });

    expect(parsed.pageCount).toBe(3);
    expect(parsed.slides).toHaveLength(2);
    expect(storeMedia).toHaveBeenCalledTimes(2);
  });

  it('refuses a longer PPTX before it stores any media, where asked to', async () => {
    const storeMedia = vi.fn(async () => 'asset');
    const pptx = await pptxWithBitmaps(3, 100);

    await expect(
      importPptxLocally(pptx, { maxSlides: 2, refuseMore: true, storeMedia }),
    ).rejects.toMatchObject(TOO_COMPLEX);
    expect(storeMedia).not.toHaveBeenCalled();
  });

  it('answers a PPTX that is much larger unpacked, one media file at a time', async () => {
    const pptx = await pptxWithBitmaps(8, 20 * 1024 * 1024);
    const sizes: number[] = [];
    const work = importPptxLocally(pptx, {
      maxSlides: 80,
      storeMedia: async ({ bytes }) => `asset-${sizes.push(bytes.byteLength)}`,
    });
    const slowest = await slowestHealthCheck(work);

    expect((await work).slides).toHaveLength(8);
    expect(sizes).toEqual(Array(8).fill(20 * 1024 * 1024));
    expect(slowest).toBeLessThan(200);
  });

  it('refuses a PPTX with more media than it may hand over', async () => {
    const storeMedia = vi.fn(async () => 'asset');
    const pptx = await pptxWithBitmaps(10, 40 * 1024 * 1024);

    await expect(importPptxLocally(pptx, { maxSlides: 80, storeMedia })).rejects.toMatchObject(
      TOO_COMPLEX,
    );
    expect(storeMedia).not.toHaveBeenCalled();
  });

  it('refuses a PPTX whose shape fills would make the course too large to save', async () => {
    const pptx = await pptxWithMedia(picture(5, 21 * 1024 * 1024));

    await expect(
      importPptxLocally(pptx, { maxSlides: 80, storeMedia: async () => 'asset' }),
    ).rejects.toMatchObject(TOO_COMPLEX);
  });

  it('stops at the first media file that cannot be stored', async () => {
    const storeMedia = vi.fn(async () => {
      throw new Error('no room');
    });

    await expect(
      importPptxLocally(await pptxWithMedia(), { maxSlides: 80, storeMedia }),
    ).rejects.toThrow('no room');
    expect(storeMedia).toHaveBeenCalledTimes(1);
  });

  it('stops storing when it is cancelled, with its files readable by this user only', async () => {
    const cancel = new AbortController();
    const modes: number[] = [];
    const storeMedia = vi.fn(async () => {
      const directory = join(tmpdir(), (await parseDirectories())[0]!);
      for (const path of [directory, join(directory, 'input'), join(directory, 'output')]) {
        modes.push((await stat(path)).mode & 0o777);
      }
      cancel.abort(new Error('deleted'));
      return 'asset';
    });

    await expect(
      importPptxLocally(await pptxWithMedia(), {
        maxSlides: 80,
        storeMedia,
        signal: cancel.signal,
      }),
    ).rejects.toThrow('deleted');
    expect(storeMedia).toHaveBeenCalledTimes(1);
    // Windows has no such modes: its temporary directory belongs to the user.
    if (process.platform !== 'win32') expect(modes).toEqual([0o700, 0o600, 0o600]);
  });

  it('gets nothing of the server environment it does not need', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://example');
    vi.stubEnv('OPENAI_API_KEY', 'example');
    vi.stubEnv('NODE_OPTIONS', '--max-old-space-size=64');
    await parsePdfLocally(textPdf(1, 1));

    const environment = Object.keys(vi.mocked(spawn).mock.lastCall![2].env!);
    expect(environment).toContain('PATH');
    for (const name of ['DATABASE_URL', 'OPENAI_API_KEY', 'NODE_OPTIONS']) {
      expect(environment).not.toContain(name);
    }
  });

  it('leaves the server free to answer while a long PDF is parsed', async () => {
    const started = performance.now();
    const work = parsePdfLocally(longPdf);
    const slowest = await slowestHealthCheck(work);

    expect((await work).text).toContain('Page 1200 line 219');
    // Enough work to notice, had it been done here.
    expect(performance.now() - started).toBeGreaterThan(1000);
    expect(slowest).toBeLessThan(200);
  });

  it('ends a parse over its memory limit, and the next file is parsed', async () => {
    const data = await plainPixels(8400, 8400);
    const image = () => ({ width: 8400, height: 8400, data });
    const work = parsePdfLocally(pdfWithImages([Array.from({ length: 6 }, image)]));
    const slowest = await slowestHealthCheck(work);

    await expect(work).rejects.toMatchObject(TOO_COMPLEX);
    expect(slowest).toBeLessThan(200);
    expect((await parsePdfLocally(textPdf(1, 1))).text).toContain('Page 1 line 0');
  });

  it('ends a parse whose JavaScript heap is full', async () => {
    vi.stubEnv('OPENMAIC_LOCAL_PARSER_HEAP_MB', '40');
    await expect(parsePdfLocally(longPdf)).rejects.toMatchObject(TOO_COMPLEX);
  });

  it('ends a parse that runs out of time', async () => {
    vi.stubEnv('OPENMAIC_LOCAL_PARSER_TIMEOUT_SECONDS', '1');
    await expect(parsePdfLocally(longPdf)).rejects.toMatchObject(TOO_COMPLEX);
  });

  it('ends a cancelled parse at once', async () => {
    const cancel = new AbortController();
    const work = parsePdfLocally(longPdf, { signal: cancel.signal });
    await vi.waitFor(() => expect(children).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const cancelled = performance.now();
    cancel.abort(new Error('deleted'));

    await expect(work).rejects.toThrow('deleted');
    expect(performance.now() - cancelled).toBeLessThan(1000);
  });

  it('reports a process that was ended from outside as worth another try', async () => {
    const work = parsePdfLocally(longPdf);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.kill('SIGKILL');

    await expect(work).rejects.toMatchObject({ retryable: true, reasonCode: undefined });
  });

  it('parses one file at a time, and a cancelled one gives up its place', async () => {
    const cancel = new AbortController();
    const told: string[] = [];
    const onWaiting = (name: string) => (waiting: boolean) => {
      told.push(`${name} ${waiting ? 'waits' : 'starts'}`);
    };
    const first = parsePdfLocally(textPdf(200, 200), { onWaiting: onWaiting('first') });
    const waiting = parsePdfLocally(textPdf(1, 1), {
      signal: cancel.signal,
      onWaiting: onWaiting('cancelled'),
    });
    const last = parsePdfLocally(textPdf(1, 1), { onWaiting: onWaiting('last') });
    await vi.waitFor(() => expect(children).toHaveLength(1));
    cancel.abort(new Error('deleted'));

    await expect(waiting).rejects.toThrow('deleted');
    await first;
    expect(children).toHaveLength(1);
    await last;
    expect(children).toHaveLength(2);
    expect(told).toEqual(['cancelled waits', 'last waits', 'last starts']);
  });

  it('ends itself when the server is gone', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'local-parser-test-'));
    try {
      await writeFile(join(directory, 'input'), longPdf);
      await writeFile(join(directory, 'job.json'), JSON.stringify({ kind: 'pdf', textOnly: true }));
      const server = spawn(
        process.execPath,
        [
          '-e',
          `const child = require('node:child_process').spawn(process.execPath,
             [${JSON.stringify(PROCESS_FILE)}, ${JSON.stringify(directory)}, '1536'],
             { stdio: ['pipe', 'ignore', 'ignore'] });
           console.log(child.pid);`,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      const [output] = (await once(server.stdout!, 'data')) as [Buffer];
      const parser = Number(output.toString());
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(isRunning(parser)).toBe(true);
      server.kill('SIGKILL');

      await vi.waitFor(() => expect(isRunning(parser)).toBe(false), 1000);
      expect(existsSync(join(directory, 'report.json'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('files a killed server left behind', () => {
  it('are deleted, and those of a running server are kept', async () => {
    const root = await mkdtemp(join(tmpdir(), 'local-parser-test-'));
    const gone = spawn(process.execPath, ['-e', '']);
    await once(gone, 'exit');
    const make = async (name: string, age = 0) => {
      await mkdir(join(root, name));
      const time = new Date(Date.now() - age);
      await utimes(join(root, name), time, time);
    };
    try {
      await make(`openmaic-parse-${hostname()}-${gone.pid}-a`);
      await make(`openmaic-parse-${hostname()}-${process.pid}-b`);
      await make(`openmaic-parse-${hostname()}-${process.ppid}-c`);
      await make('openmaic-parse-elsewhere-1-d');
      await make('openmaic-parse-elsewhere-1-e', 25 * 60 * 60 * 1000);
      await make('another-directory');

      expect(await removeLeftoverParseDirectories(root)).toBe(3);
      expect((await readdir(root)).sort()).toEqual([
        'another-directory',
        'openmaic-parse-elsewhere-1-d',
        `openmaic-parse-${hostname()}-${process.ppid}-c`,
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

import { BlobReader, ZipWriter } from '@zip.js/zip.js';
import { createWriteStream, openAsBlob } from 'node:fs';
import { Writable } from 'node:stream';
import { copyFile, mkdir, open, writeFile, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Page } from 'puppeteer-core';
import { VIDEO_SOURCE_VERSION } from '../../lib/video-export/source-version.js';
import { config } from './config.js';
import { InvalidProjectError, unzipProject } from './unzip.js';
import type { RenderOptions } from './types.js';

export type OutputExtension = 'mp4' | 'zip' | 'srt' | 'vtt';
const formats = new Map<string, OutputExtension>([
  ['video', 'mp4'],
  ['subtitles-srt', 'srt'],
  ['subtitles-vtt', 'vtt'],
  ['video-project', 'zip'],
]);

export async function extractSource(
  bytes: Blob,
  dir: string,
): Promise<{ options: RenderOptions; extension: OutputExtension }> {
  const source = join(dir, 'source');
  await unzipProject(bytes, source);
  const data = await readFile(join(source, 'source.json'), 'utf8');
  let input;
  try {
    input = JSON.parse(data);
  } catch {
    throw new InvalidProjectError('Invalid source.json');
  }
  if (input?.version !== VIDEO_SOURCE_VERSION)
    throw new InvalidProjectError('Unsupported source version');
  const { fps, quality, resolution, format, media } = input;
  const extension = formats.get(format);
  if (
    !extension ||
    ![24, 30, 60].includes(fps) ||
    !['draft', 'standard', 'high'].includes(quality) ||
    !['720p', '1080p', '4k'].includes(resolution) ||
    !media ||
    typeof media !== 'object' ||
    !Object.values(media).every(
      (value) =>
        value !== null &&
        typeof value === 'object' &&
        'path' in value &&
        typeof value.path === 'string' &&
        /^media\/\d+$/.test(value.path),
    )
  ) {
    throw new InvalidProjectError('Invalid source options');
  }
  return { extension, options: { fps, quality, format: 'mp4' } };
}

const origin = 'https://compile.invalid';
const bundle = fileURLToPath(new URL('../dist/compile/', import.meta.url));
export async function openCompilePage(page: Page, source: string) {
  await page.setRequestInterception(true);
  page.on('request', async (request) => {
    try {
      const url = new URL(request.url());
      if (url.origin !== origin || request.method() !== 'GET') return await request.abort();
      const path = url.pathname.slice(1);
      if (!path)
        return await request.respond({
          status: 200,
          contentType: 'text/html',
          headers: {
            // The renderer uses bundled WebAssembly for syntax highlighting.
            'content-security-policy':
              "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src data: blob:; media-src blob: data:; font-src 'self' blob: data:; connect-src 'self' blob: data:; base-uri 'none'",
          },
          body: '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/bundle.css"><body><script src="/bundle.js"></script>',
        });
      const asset =
        /^(?:bundle\.(?:js|css)|fonts\/[\w.-]+\.woff2?|vendor\/gsap\.min\.js|vendor\/video-export\/fonts\/[\w.-]+\.woff2)$/.test(
          path,
        );
      if (!asset && path !== 'source.json') return await request.abort();
      const contentType = path.endsWith('.js')
        ? 'text/javascript'
        : path.endsWith('.css')
          ? 'text/css'
          : path.endsWith('.woff2')
            ? 'font/woff2'
            : 'application/octet-stream';
      await request.respond({
        status: 200,
        contentType,
        headers: { 'x-content-type-options': 'nosniff' },
        body: await readFile(join(asset ? bundle : source, path)),
      });
    } catch {
      await request.abort().catch(() => {});
    }
  });
  await page.goto(origin);
}

type CompileWindow = Window & {
  compile: (input: FileList) => Promise<{
    files: { path: string; blob: Blob; source?: string }[];
    skipped: number;
    text?: string;
  }>;
};

async function archiveProject(dir: string, paths: string[], output: string, signal: AbortSignal) {
  const file = createWriteStream(output, { flags: 'wx' });
  const zip = new ZipWriter(Writable.toWeb(file), { level: 0, useWebWorkers: false });
  try {
    for (const path of paths) {
      signal.throwIfAborted();
      await zip.add(path, new BlobReader(await openAsBlob(join(dir, path))), { signal });
    }
    await zip.close();
  } finally {
    file.destroy();
  }
}
export async function compileSource(
  dir: string,
  output: string,
  extension: OutputExtension,
  cancel: AbortSignal,
) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(300_000)]);
  signal.throwIfAborted();
  const browser = await puppeteer.launch({
    executablePath:
      process.env.PRODUCER_HEADLESS_SHELL_PATH || process.env.PUPPETEER_EXECUTABLE_PATH,
    headless: true,
    signal,
    protocolTimeout: 310_000,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const stop = () => browser.process()?.kill('SIGKILL');
  signal.addEventListener('abort', stop, { once: true });
  const source = join(dir, 'source');
  try {
    signal.throwIfAborted();
    const page = await browser.newPage();
    await openCompilePage(page, source);
    // Chromium File slices are disk-backed. The media demuxer can seek to
    // the metadata and first frame without transferring a clip over DevTools.
    const input = await page.evaluateHandle(() => {
      const el = document.createElement('input');
      el.type = 'file';
      el.multiple = true;
      return document.body.appendChild(el);
    });
    const media = join(source, 'media');
    const names = await readdir(media).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    if (names.length) await input.uploadFile(...names.map((name) => join(media, name)));
    const result = await input.evaluateHandle((el) =>
      (window as unknown as CompileWindow).compile(el.files!),
    );
    if (extension === 'srt' || extension === 'vtt') {
      const { text, skipped } = await result.evaluate(({ text, skipped }) => ({ text, skipped }));
      if (typeof text !== 'string') throw new InvalidProjectError('Missing subtitles');
      await writeFile(output, text, { signal });
      return skipped;
    }
    const { files, skipped } = await result.evaluate(({ files, skipped }) => ({
      files: files.map(({ path, source, blob }) => ({ path, source, size: blob.size })),
      skipped,
    }));
    if (files.length > config.maxEntries || !files.some((f) => f.path === 'index.html'))
      throw new InvalidProjectError('Invalid compiled project');
    let total = 0;
    for (const [index, { path, source: src, size }] of files.entries()) {
      signal.throwIfAborted();
      total += size;
      if (size > config.maxEntryBytes || total > config.maxExpandedBytes)
        throw new InvalidProjectError('Compile result too large');
      if (
        !path ||
        /[\\:\0]/.test(path) ||
        path.split('/').some((part) => !part || part === '.' || part === '..') ||
        /^(?:source(?:\/|$)|output\.)/i.test(path)
      )
        throw new InvalidProjectError('Invalid project path');
      const target = join(dir, path);
      await mkdir(dirname(target), { recursive: true });
      if (src) {
        if (!/^media\/\d+$/.test(src)) throw new InvalidProjectError('Invalid clip path');
        await copyFile(join(source, src), target);
        continue;
      }
      // Only generated files cross DevTools, one bounded message at a time.
      const handle = await open(target, 'wx');
      try {
        for (let start = 0; start < size; start += 1024 * 1024) {
          signal.throwIfAborted();
          const data = await result.evaluate(
            ({ files }, index, start) =>
              new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onerror = () => reject(reader.error);
                reader.onload = () => resolve(String(reader.result).split(',')[1]);
                reader.readAsDataURL(files[index].blob.slice(start, start + 1024 * 1024));
              }),
            index,
            start,
          );
          await handle.writeFile(Buffer.from(data, 'base64'));
        }
      } finally {
        await handle.close();
      }
    }
    await rm(source, { recursive: true });
    if (extension === 'zip')
      await archiveProject(
        dir,
        files.map((f) => f.path),
        output,
        signal,
      );
    signal.throwIfAborted();
    return skipped;
  } finally {
    signal.removeEventListener('abort', stop);
    await browser.close().catch(stop);
  }
}

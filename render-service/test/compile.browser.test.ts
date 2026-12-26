import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import puppeteer from 'puppeteer-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VIDEO_SOURCE_VERSION } from '../../lib/video-export/source-version.js';
import { fontUrl } from '../../packages/@openmaic/renderer/fonts.config.mjs';
import { compileSource, extractSource, openCompilePage } from '../src/compile.js';

const executablePath =
  process.env.PRODUCER_HEADLESS_SHELL_PATH ||
  process.env.PUPPETEER_EXECUTABLE_PATH ||
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
let dir: string;
beforeEach(async () => {
  if (executablePath) vi.stubEnv('PUPPETEER_EXECUTABLE_PATH', executablePath);
  dir = await mkdtemp(join(tmpdir(), 'compile course '));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function sample(version = VIDEO_SOURCE_VERSION, format = 'video-project') {
  const stage = { id: 'stage', name: 'Tides' };
  const slide = {
    id: 'canvas',
    viewportSize: 1000,
    viewportRatio: 0.5625,
    theme: {
      backgroundColor: '#fff',
      themeColors: ['#2563eb'],
      fontColor: '#111',
      fontName: 'sans-serif',
    },
    elements: [
      {
        id: 'v',
        type: 'video',
        left: 0,
        top: 0,
        width: 200,
        height: 150,
        rotate: 0,
        src: 'missing',
        autoplay: false,
      },
    ],
  };
  const scenes = [
    {
      id: 'first',
      stageId: stage.id,
      title: 'Moon',
      order: 0,
      type: 'slide',
      content: { type: 'slide', canvas: slide },
      actions: [
        { id: 'say', type: 'speech', text: 'High tide' },
        { id: 'play', type: 'play_video', elementId: 'v' },
      ],
    },
    {
      id: 'next',
      stageId: stage.id,
      title: 'Sea',
      order: 1,
      type: 'interactive',
      content: { type: 'interactive', html: '<script>document.title="ran"</script>' },
    },
  ];
  return new Blob([
    zipSync({
      'source.json': strToU8(
        JSON.stringify({
          version,
          stage,
          scenes,
          language: 'en-US',
          resolution: '720p',
          format,
          fps: 30,
          quality: 'standard',
          burnInSubtitles: false,
          media: {},
          interactive: { next: { id: 'interactive:next', present: true } },
        }),
      ),
    }),
  ]);
}

it('rejects a different package version before admission completes', async () => {
  await expect(extractSource(sample(VIDEO_SOURCE_VERSION + 1), dir)).rejects.toThrow(
    'Unsupported source version',
  );
});

describe.skipIf(!executablePath)('compile page', () => {
  it('refuses requests outside the package and bundle', async () => {
    const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage();
      await openCompilePage(page, dir);
      expect(
        await page.evaluate(async () =>
          Promise.all(
            ['/other-job/source.json', 'https://outside.invalid/'].map((url) =>
              fetch(url).then(
                () => true,
                () => false,
              ),
            ),
          ),
        ),
      ).toEqual([false, false]);
    } finally {
      await browser.close();
    }
  }, 30000);
  it('compiles slides and subtitles, reporting an unavailable video', async () => {
    const { extension } = await extractSource(sample(), dir);
    const output = join(dir, 'course.zip');
    expect(await compileSource(dir, output, extension, new AbortController().signal)).toBe(1);
    const archive = unzipSync(await readFile(output));
    expect(Object.keys(archive).some((name) => name.endsWith('.png'))).toBe(true);
    expect(new TextDecoder().decode(archive['subtitles.srt'])).toContain('High tide');
    expect(archive['index.html']).toBeDefined();
  }, 60000);
  it('captures a slide in the bundled fonts and those of the package', async () => {
    const url = fontUrl('LXGWWenKai');
    const faces = await readdir(new URL('../dist/compile/fonts/', import.meta.url));
    const face = await readFile(
      new URL(
        `../dist/compile/fonts/${faces.find((name) => /^jetbrains-mono-latin-400.*woff2$/.test(name))}`,
        import.meta.url,
      ),
    );
    async function capture(font: string, packaged: boolean) {
      const files = unzipSync(new Uint8Array(await sample().arrayBuffer()));
      const source = JSON.parse(new TextDecoder().decode(files['source.json']));
      source.scenes[0].content.canvas.elements = [
        {
          id: 'text',
          type: 'text',
          ...{ left: 0, top: 0, width: 900, height: 200, rotate: 0 },
          defaultFontName: font,
          defaultColor: '#111',
          content: '<p>Illicit wavelengths</p>',
        },
      ];
      source.scenes[0].actions.pop();
      if (packaged) source.media[url] = { path: 'media/0', mime: 'font/woff2', kind: 'font' };
      const work = await mkdtemp(join(dir, 'job-'));
      const { extension } = await extractSource(
        new Blob([
          zipSync({
            'source.json': strToU8(JSON.stringify(source)),
            ...(packaged ? { 'media/0': new Uint8Array(face) } : {}),
          }),
        ]),
        work,
      );
      const output = join(work, 'course.zip');
      await compileSource(work, output, extension, new AbortController().signal);
      const archive = unzipSync(await readFile(output));
      const frame = Object.keys(archive).find((name) => name.endsWith('.png'))!;
      return Buffer.from(archive[frame]!).toString('base64');
    }
    const bundled = await capture('JetBrains Mono', false);
    // The packaged file is that same face under the name of another.
    expect(await capture('LXGW WenKai', true)).toBe(bundled);
    expect(await capture('LXGW WenKai', false)).not.toBe(bundled);
    expect(await capture('serif', false)).not.toBe(bundled);
  }, 120000);
  it('extracts an MP4 job into the directory used by the producer', async () => {
    const { extension } = await extractSource(sample(VIDEO_SOURCE_VERSION, 'video'), dir);
    const output = join(dir, 'output.mp4');
    await compileSource(dir, output, extension, new AbortController().signal);
    expect(await readFile(join(dir, 'index.html'), 'utf8')).toContain('Tides');
    await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 60000);

  it('writes a subtitle download directly', async () => {
    const { extension } = await extractSource(sample(VIDEO_SOURCE_VERSION, 'subtitles-vtt'), dir);
    const output = join(dir, 'output.vtt');
    await compileSource(dir, output, extension, new AbortController().signal);
    expect(await readFile(output, 'utf8')).toMatch(/^WEBVTT[\s\S]*High tide/);
  }, 60000);
});

/** What a course export is written with and loads: the archive writer and the public files. */
import { stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ load: vi.fn(), local: vi.fn() }));
vi.mock('@/lib/server/classroom-media-files', () => ({ classroomMediaAt: mocks.local }));
vi.mock('@/lib/server/course-export/assets', () => ({ courseAssets: async () => ({}) }));
vi.mock('@/lib/server/course-export/projects', () => ({ packageProjects: async () => [] }));
vi.mock('@/lib/server/fetch-with-redirect-validation', () => ({
  fetchWithRedirectValidation: mocks.load,
}));
vi.mock('@/lib/server/ssrf-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/ssrf-guard')>()),
  validateUrlForSSRF: async (url: string) =>
    new URL(url).hostname === 'inside.example' ? 'Not allowed' : null,
}));

import { PUBLIC_FILE_LIMITS, publicFiles } from '@/lib/server/course-export/public-files';
import { StoredZipWriter } from '@/lib/server/course-export/stored-zip';

import { coursePackage } from '@/lib/server/course-export/course-package';
import type { ExportContext } from '@/lib/server/course-export/runner';
import { openBytes } from '../import/_package';

describe('the archive writer', () => {
  it('writes what the import and other readers read', async () => {
    const files = { 'media/Zoë 1.png': randomBytes(5000), 'empty.txt': Buffer.alloc(0) };
    const zip = new StoredZipWriter(1_000_000);
    const pieces: Uint8Array[] = [];
    for (const [path, bytes] of Object.entries(files)) pieces.push(...zip.file(path, bytes));
    pieces.push(...zip.end());
    const archive = Buffer.concat(pieces);
    const ours = await openBytes(archive);
    const theirs = await JSZip.loadAsync(archive);
    for (const [path, bytes] of Object.entries(files)) {
      expect(Buffer.from(await ours.read(path)).equals(bytes), path).toBe(true);
      expect((await theirs.file(path)!.async('nodebuffer')).equals(bytes), path).toBe(true);
    }
  });

  it('stops before the archive is larger than it may be, its directory included', () => {
    const size = (limit: number) => {
      const zip = new StoredZipWriter(limit);
      const pieces = [...zip.file('a', Buffer.alloc(100)), ...zip.end()];
      return pieces.reduce((total, { byteLength }) => total + byteLength, 0);
    };
    const exact = size(10_000);
    expect(size(exact)).toBe(exact);
    expect(() => size(exact - 1)).toThrow(expect.objectContaining({ code: 'EXPORT_TOO_LARGE' }));
  });

  it('rejects a streamed entry that exceeds the limit or changes between reads', async () => {
    let reads = 0;
    async function* open() {
      yield Buffer.alloc(100, ++reads);
    }
    async function write(limit: number) {
      const file = new StoredZipWriter(limit).stream('clip.mp4', open);
      while (!(await file.next()).done) continue;
    }
    await expect(write(99)).rejects.toMatchObject({ code: 'EXPORT_TOO_LARGE' });
    await expect(write(1000)).rejects.toThrow('changed');
  });

  it.each(['../a', '/a', 'a\\b', ''])('refuses the path %j', (path) => {
    expect(() => [...new StoredZipWriter(1000).file(path, Buffer.alloc(1))]).toThrow('path');
  });

  it('refuses a path twice', () => {
    const zip = new StoredZipWriter(1000);
    expect([...zip.file('a', Buffer.alloc(1))]).toHaveLength(2);
    expect(() => [...zip.file('a', Buffer.alloc(1))]).toThrow('path');
  });
});

describe('the public files of an export', () => {
  const limits = (changed: Partial<typeof PUBLIC_FILE_LIMITS>) => ({
    ...PUBLIC_FILE_LIMITS,
    ...changed,
  });
  const open = (changed = {}, signal = new AbortController().signal) =>
    publicFiles('owner', signal, limits(changed));
  const statusOf = async (files: ReturnType<typeof open>, url: string) =>
    (await files.fetch(url)).status;

  afterEach(() => mocks.load.mockReset());

  it('charges local narration against the same budget as linked files', async () => {
    const bytes = (await stat('package.json')).size;
    mocks.local.mockResolvedValueOnce({
      path: 'package.json',
      size: bytes,
      contentType: 'audio/mpeg',
    });
    mocks.load.mockImplementation(async () => new Response('x'));
    const files = open({ totalBytes: bytes });
    try {
      expect(await statusOf(files, '/api/classroom-media/c/audio/a.mp3')).toBe(200);
      expect(await statusOf(files, 'https://a.example/2')).toBe(413);
    } finally {
      files.close();
    }
  });

  it('reports narration lost when its audio id is an address', async () => {
    const audioId = '/api/classroom-media/c/audio/missing.mp3';
    const actions = [{ type: 'speech', text: 'hello', audioId }];
    const scene = { type: 'slide', content: { type: 'slide', canvas: { elements: [] } }, actions };
    const file = coursePackage({
      ownerId: 'owner',
      courseId: 'c',
      source: { stage: { id: 'c' }, scenes: [scene] },
      signal: new AbortController().signal,
      progress: async () => {},
    } as unknown as ExportContext);
    let result = await file.next();
    while (!result.done) result = await file.next();
    expect(result.value.notices).toMatchObject({ missingMedia: 1 });
  });

  it('loads a file with its type', async () => {
    mocks.load.mockResolvedValue(new Response('x', { headers: { 'content-type': 'text/css' } }));
    const response = await open().fetch('https://a.example/x.css');
    expect(await response.text()).toBe('x');
    expect(response.headers.get('content-type')).toBe('text/css');
  });

  it('never asks an address inside the network, or one that is no web address', async () => {
    const files = open();
    expect(await statusOf(files, 'http://inside.example/x')).toBe(403);
    expect(await statusOf(files, 'file:///etc/passwd')).toBe(403);
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it('refuses a file that is too large, and all others once too much was loaded', async () => {
    mocks.load.mockImplementation(async () => new Response(Buffer.alloc(60)));
    const small = open({ fileBytes: 50 });
    expect(await statusOf(small, 'https://a.example/1')).toBe(413);
    const files = open({ fileBytes: 100, totalBytes: 100 });
    expect(await statusOf(files, 'https://a.example/1')).toBe(200);
    expect(await statusOf(files, 'https://a.example/2')).toBe(413);
  });

  it('gives a site only so much time, and all of them together', async () => {
    mocks.load.mockImplementation(
      (_url: string, { signal }: RequestInit) =>
        new Promise((_, reject) =>
          signal!.addEventListener('abort', () => reject(signal!.reason as Error)),
        ),
    );
    const files = open({ fileTimeoutMs: 30, totalTimeoutMs: 50 });
    await expect(files.fetch('https://slow.example/1')).rejects.toThrow();
    await expect(files.fetch('https://slow.example/2')).rejects.toThrow();
    await vi.waitFor(async () =>
      expect(await statusOf(files, 'https://slow.example/3').catch(() => 0)).toBe(413),
    );
  });

  it('loads only so many at once', async () => {
    let now = 0;
    let most = 0;
    mocks.load.mockImplementation(async () => {
      most = Math.max(most, (now += 1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      now -= 1;
      return new Response('x');
    });
    const files = open({ concurrency: 2 });
    await Promise.all([1, 2, 3, 4, 5].map((n) => files.fetch(`https://a.example/${n}`)));
    expect(mocks.load).toHaveBeenCalledTimes(5);
    expect(most).toBe(2);
  });
});

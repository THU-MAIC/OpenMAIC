/** What an import accepts as the archive of a course package. */
import { crc32, deflateRawSync } from 'node:zlib';
import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';

import { ARCHIVE_LIMITS, openPackageArchive } from '@/lib/server/course-import/archive';
import { PackageUnavailableError } from '@/lib/server/course-import/failure';

import { openBytes, openZip, writeZip } from './_package';

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const INVALID = { name: 'ImportFailure', code: 'IMPORT_INVALID_PACKAGE' };
const TOO_LARGE = { name: 'ImportFailure', code: 'IMPORT_TOO_LARGE' };
const limits = (changed: Partial<typeof ARCHIVE_LIMITS>) => ({ ...ARCHIVE_LIMITS, ...changed });

describe('the archive of a course package', () => {
  it('reads the files of a package an export wrote, stored or compressed', async () => {
    const zip = new JSZip();
    zip.file('manifest.json', '{"formatVersion":1}');
    zip.file('media/marée.png', new Uint8Array([1, 2, 3]), { compression: 'STORE' });
    zip.folder('audio');
    const archive = await openZip(zip);
    expect(new Map(archive.files)).toEqual(
      new Map([
        ['manifest.json', 19],
        ['media/marée.png', 3],
      ]),
    );
    expect(text(await archive.read('manifest.json'))).toBe('{"formatVersion":1}');
    expect([...(await archive.read('media/marée.png'))]).toEqual([1, 2, 3]);
    await expect(archive.read('media/other.png')).rejects.toThrow('media/other.png');
  });

  it('reads it from parts, however short each answer is', async () => {
    const bytes = writeZip([{ name: 'manifest.json', data: 'x'.repeat(5000) }]);
    const range = vi.fn(async (start: number, end: number) =>
      bytes.subarray(start, Math.min(end, start + 700)),
    );
    const archive = await openPackageArchive(range, bytes.byteLength);
    expect(text(await archive.read('manifest.json'))).toBe('x'.repeat(5000));
  });

  it.each([
    ['a path out of the package', { name: '../../etc/passwd' }],
    ['one hidden in the middle', { name: 'media/../../secret' }],
    ['an absolute path', { name: '/etc/passwd' }],
    ['a Windows drive', { name: 'C:/Windows/system.ini' }],
    ['a path out of it with backslashes', { name: '..\\..\\secret' }],
    ['a NUL in a name', { name: 'media/a.png\0.exe' }],
    ['a symbolic link', { name: 'media/a.png', data: '/etc/passwd', mode: 0o120777 }],
    ['an encrypted file', { name: 'media/a.png', data: 'x', flags: 1 }],
    ['a compression no export uses', { name: 'media/a.png', data: 'x', method: 12 }],
  ])('refuses %s', async (_what, entry) => {
    const bytes = writeZip([{ name: 'manifest.json', data: '{}' }, entry]);
    await expect(openBytes(bytes)).rejects.toMatchObject(INVALID);
  });

  it('refuses a name that is in it twice, also written with a backslash', async () => {
    for (const again of ['media/a.png', 'media\\a.png']) {
      const bytes = writeZip([
        { name: 'media/a.png', data: 'one' },
        { name: again, data: 'two' },
      ]);
      await expect(openBytes(bytes)).rejects.toMatchObject(INVALID);
    }
  });

  it('limits the entries, whatever the archive says their number is', async () => {
    const entries = ['a', 'b', 'c', 'd'].map((name) => ({ name }));
    const few = limits({ entries: 3 });
    await expect(openBytes(writeZip(entries), few)).rejects.toMatchObject(TOO_LARGE);
    await expect(openBytes(writeZip(entries, 60_000))).rejects.toMatchObject(TOO_LARGE);
    // With a number that is too low, the entries after it are not read.
    const understated = await openBytes(writeZip(entries, 2), few).catch((error) => error);
    if (understated instanceof Error) expect(understated).toMatchObject(INVALID);
    else expect(understated.files.size).toBe(2);
  });

  it('limits a file, the manifest and all of them together, before unpacking any', async () => {
    const two = [
      { name: 'media/a.mp4', data: 'x'.repeat(60) },
      { name: 'media/b.mp4', data: 'x'.repeat(60) },
    ];
    await expect(openBytes(writeZip(two), limits({ fileBytes: 60 }))).resolves.toBeTruthy();
    for (const tight of [{ fileBytes: 59 }, { totalBytes: 119 }]) {
      await expect(openBytes(writeZip(two), limits(tight))).rejects.toMatchObject(TOO_LARGE);
    }
    const manifest = writeZip([{ name: 'manifest.json', data: 'x'.repeat(60) }]);
    await expect(openBytes(manifest, limits({ manifestBytes: 59 }))).rejects.toMatchObject(
      TOO_LARGE,
    );
  });

  it('stops unpacking a file that is longer than it says', async () => {
    const content = Buffer.alloc(10 * 1024 * 1024);
    const bytes = writeZip([
      { name: 'media/a.mp4', data: deflateRawSync(content), method: 8, size: 1000 },
    ]);
    const archive = await openBytes(bytes);
    await expect(archive.read('media/a.mp4')).rejects.toMatchObject(INVALID);
  });

  it('notices a file that is shorter than it says, or changed', async () => {
    const content = Buffer.from('narration');
    const data = deflateRawSync(content);
    const crc = crc32(content);
    const bytes = writeZip([
      { name: 'good', data, method: 8, size: content.byteLength, crc },
      { name: 'short', data, method: 8, size: 1000, crc },
      { name: 'changed', data, method: 8, size: content.byteLength, crc: crc ^ 1 },
      { name: 'garbage', data: 'no deflate data', method: 8, size: 20 },
    ]);
    const archive = await openBytes(bytes);
    expect(text(await archive.read('good'))).toBe('narration');
    for (const name of ['short', 'changed', 'garbage']) {
      await expect(archive.read(name), name).rejects.toMatchObject(INVALID);
    }
  });

  it('refuses what is no ZIP, or only the beginning of one', async () => {
    const whole = writeZip([{ name: 'manifest.json', data: '{}'.repeat(500) }]);
    for (const bytes of [
      Buffer.from('not a zip'),
      Buffer.alloc(100_000),
      whole.subarray(0, 600),
      // Its directory is there, and the files before it are not.
      whole.subarray(400),
    ]) {
      const opened = openBytes(bytes).then((archive) => archive.read('manifest.json'));
      await expect(opened).rejects.toMatchObject(INVALID);
    }
  });

  it('does not blame the package when its bytes cannot be read', async () => {
    const bytes = writeZip([{ name: 'manifest.json', data: '{}' }]);
    const failing = openPackageArchive(async () => {
      throw new Error('the bucket is away');
    }, bytes.byteLength);
    await expect(failing).rejects.toBeInstanceOf(PackageUnavailableError);

    let away = false;
    const archive = await openPackageArchive(async (start, end) => {
      if (away) throw new Error('the bucket is away');
      return bytes.subarray(start, end);
    }, bytes.byteLength);
    away = true;
    await expect(archive.read('manifest.json')).rejects.toBeInstanceOf(PackageUnavailableError);
  });
});

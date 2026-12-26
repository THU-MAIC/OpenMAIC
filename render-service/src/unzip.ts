/** The Runtime sends source.json and numbered media files. Read the directory
 * first so limits are checked before a single entry is expanded. */
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { BlobReader, ZipReader } from '@zip.js/zip.js';
import { config } from './config.js';

export class InvalidProjectError extends Error {}

export async function unzipProject(zip: Blob, destDir: string) {
  const reader = new ZipReader(new BlobReader(zip), { useWebWorkers: false });
  try {
    const entries = [];
    let total = 0;
    for await (const entry of reader.getEntriesGenerator()) {
      if (entry.directory) continue;
      if (!/^(?:source\.json|media\/\d+)$/.test(entry.filename) || entry.encrypted)
        throw new InvalidProjectError('Unexpected source file');
      const size = entry.uncompressedSize;
      total += size;
      if (
        entries.length >= config.maxEntries ||
        size > config.maxEntryBytes ||
        total > config.maxExpandedBytes ||
        size > entry.compressedSize * config.maxCompressionRatio
      )
        throw new InvalidProjectError('Archive exceeds extraction limits');
      entries.push(entry);
    }
    if (!entries.some((entry) => entry.filename === 'source.json'))
      throw new InvalidProjectError('Missing source.json');
    for (const entry of entries) {
      const path = join(destDir, entry.filename);
      await mkdir(dirname(path), { recursive: true });
      const file = createWriteStream(path, { flags: 'wx' });
      try {
        await entry.getData(Writable.toWeb(file), { checkSignature: true });
      } finally {
        file.destroy();
      }
    }
  } catch (error) {
    if (error instanceof InvalidProjectError) throw error;
    throw new InvalidProjectError('Invalid source archive');
  } finally {
    await reader.close();
  }
}

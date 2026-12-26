/**
 * The ZIP archive of a course package, read from its stored upload parts. The
 * package is a stranger's file: its directory is checked as a whole before
 * anything is decompressed, and no path in it is ever used as one on disk.
 */
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import { fromRandomAccessReaderPromise, RandomAccessReader, type Entry, type ZipFile } from 'yauzl';

import { ImportFailure, PackageUnavailableError } from './failure';

export const MANIFEST_PATH = 'manifest.json';

export const ARCHIVE_LIMITS = {
  /** Entries, folders included. */
  entries: 10_000,
  /** Everything in it, decompressed. */
  totalBytes: 2 * 1024 * 1024 * 1024,
  /** `manifest.json`, which is parsed as a whole. */
  manifestBytes: 64 * 1024 * 1024,
  /** Any other file, which is held in memory while it is stored. */
  fileBytes: 200 * 1024 * 1024,
};
export type ArchiveLimits = typeof ARCHIVE_LIMITS;

const STORED = 0;
const DEFLATED = 8;
const FILE_TYPE = 0o170000;
const SYMBOLIC_LINK = 0o120000;

export interface PackageArchive {
  /** The decompressed size of every file, by its path. Folders are left out. */
  readonly files: ReadonlyMap<string, number>;
  read(path: string): Promise<Uint8Array>;
}

/** Answers bytes of the archive from `start` on: at least one, and none from `end` on. Both are inside it. */
export type ReadRange = (start: number, end: number) => Promise<Uint8Array>;

class RangeReader extends RandomAccessReader {
  /** Set once the archive's bytes could not be read; yauzl may word the error anew. */
  failure?: PackageUnavailableError;

  constructor(
    private readonly range: ReadRange,
    private readonly size: number,
  ) {
    super();
  }

  override _readStreamForRange(start: number, end: number): Readable {
    return Readable.from(this.bytes(start, end), { objectMode: false });
  }

  private async *bytes(start: number, end: number) {
    // An offset past the end is the package's claim; the reader misses the bytes.
    const last = Math.min(end, this.size);
    for (let at = start; at < last; ) {
      let chunk: Uint8Array;
      try {
        chunk = await this.range(at, last);
      } catch (error) {
        throw (this.failure ??= new PackageUnavailableError(error));
      }
      yield chunk;
      at += chunk.byteLength;
    }
  }
}

const invalid = (message: string) => new ImportFailure('IMPORT_INVALID_PACKAGE', message);
const tooLarge = (message: string) => new ImportFailure('IMPORT_TOO_LARGE', message);

/** The entry as a file of a course package; throws for one it never has. */
function checkEntry(entry: Entry, limits: ArchiveLimits): void {
  const name = JSON.stringify(entry.fileName);
  if (entry.fileName.includes('\0')) throw invalid(`${name} is no file name`);
  if (entry.isEncrypted()) throw invalid(`${name} is encrypted`);
  if (entry.compressionMethod !== STORED && entry.compressionMethod !== DEFLATED) {
    throw invalid(`${name} has compression method ${entry.compressionMethod}`);
  }
  // The Unix mode, where the archive was made on such a system.
  if (((entry.externalFileAttributes >>> 16) & FILE_TYPE) === SYMBOLIC_LINK) {
    throw invalid(`${name} is a symbolic link`);
  }
  const limit = entry.fileName === MANIFEST_PATH ? limits.manifestBytes : limits.fileBytes;
  if (entry.uncompressedSize > limit) {
    throw tooLarge(`${name} has ${entry.uncompressedSize} bytes, more than ${limit}`);
  }
}

async function readDirectory(zip: ZipFile, limits: ArchiveLimits): Promise<Map<string, Entry>> {
  if (zip.entryCount > limits.entries) throw tooLarge(`${zip.entryCount} entries`);
  const entries = new Map<string, Entry>();
  let totalBytes = 0;
  // Absolute paths, drive letters and `..` are refused by the reader itself.
  for await (const entry of zip.eachEntry()) {
    totalBytes += entry.uncompressedSize;
    if (totalBytes > limits.totalBytes) throw tooLarge('Too many bytes in total');
    if (entry.fileName.endsWith('/')) continue;
    checkEntry(entry, limits);
    if (entries.has(entry.fileName)) {
      throw invalid(`${JSON.stringify(entry.fileName)} is in it twice`);
    }
    entries.set(entry.fileName, entry);
  }
  return entries;
}

async function readEntry(zip: ZipFile, entry: Entry): Promise<Uint8Array> {
  const bytes = Buffer.allocUnsafe(entry.uncompressedSize);
  const stream = await zip.openReadStreamPromise(entry);
  let used = 0;
  // The reader ends the stream with an error once it is longer than declared.
  for await (const chunk of stream as AsyncIterable<Buffer>) used += chunk.copy(bytes, used);
  if (used !== bytes.byteLength || crc32(bytes) !== entry.crc32) {
    throw new Error(`${JSON.stringify(entry.fileName)} is damaged`);
  }
  return bytes;
}

/**
 * Open an archive of `size` bytes and check everything its directory says.
 * Opening and reading throw an {@link ImportFailure} for what is wrong with the
 * package, and {@link PackageUnavailableError} when `range` failed.
 */
export async function openPackageArchive(
  range: ReadRange,
  size: number,
  limits: ArchiveLimits = ARCHIVE_LIMITS,
): Promise<PackageArchive> {
  const reader = new RangeReader(range, size);
  const reading = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      if (reader.failure) throw reader.failure;
      if (error instanceof ImportFailure) throw error;
      throw invalid(error instanceof Error ? error.message : String(error));
    }
  };
  return reading(async () => {
    const zip = await fromRandomAccessReaderPromise(reader, size, { autoClose: false });
    const entries = await readDirectory(zip, limits);
    return {
      files: new Map([...entries].map(([path, entry]) => [path, entry.uncompressedSize])),
      read: (path) => {
        const entry = entries.get(path);
        if (!entry) return Promise.reject(new Error(`No ${JSON.stringify(path)} in the package`));
        return reading(() => readEntry(zip, entry));
      },
    };
  });
}

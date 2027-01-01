/**
 * A ZIP archive written piece by piece, without compression (media is
 * compressed already). The layout is that of `buildStoredZip` in
 * `@openmaic/exporter`, which needs every file at once.
 *
 * Plain ZIP, without ZIP64: `maxBytes` has to stay below 4 GiB.
 */
import { crc32 } from 'node:zlib';

import { isSafeArchivePath, STORED_ZIP_MAX_ENTRIES } from '@openmaic/exporter/zip';

import { tooLarge } from './errors';

/** Names are UTF-8. */
const FLAG_UTF8 = 0x0800;
const VERSION_NEEDED = 20;
/** Made by Unix, so the permissions apply: a regular file, rw-r--r--. */
const VERSION_MADE_BY = (3 << 8) | VERSION_NEEDED;
const UNIX_FILE_ATTRIBUTES = (0o100644 << 16) >>> 0;
const END_BYTES = 22;

function dosDateTime(date: Date): [time: number, date: number] {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  return [
    (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  ];
}

export class StoredZipWriter {
  private readonly stamp: [number, number];
  private readonly paths = new Set<string>();
  private readonly central: Buffer[] = [];
  private centralBytes = 0;
  private offset = 0;

  constructor(
    private readonly maxBytes: number,
    date = new Date(),
  ) {
    this.stamp = dosDateTime(date);
  }

  /** The bytes of one more file in the archive. */
  *file(path: string, data: Uint8Array): Generator<Uint8Array> {
    yield this.header(path, data.byteLength, crc32(data));
    yield data;
  }

  /** Readers such as LibreOffice need the checksum in the local header of stored files. */
  async *stream(path: string, open: () => AsyncIterable<Uint8Array>) {
    let size = 0;
    let checksum = 0;
    for await (const chunk of open()) {
      size += chunk.byteLength;
      if (this.offset + size > this.maxBytes) throw tooLarge('The archive is too large');
      checksum = crc32(chunk, checksum);
    }
    yield this.header(path, size, checksum);
    let actual = 0;
    for await (const chunk of open()) {
      size -= chunk.byteLength;
      if (size < 0) throw new Error('The file grew during export');
      actual = crc32(chunk, actual);
      yield chunk;
    }
    if (size || actual !== checksum) throw new Error('The file changed during export');
  }

  private header(path: string, size: number, checksum: number) {
    const directory = size === 0 && path.endsWith('/');
    if (!isSafeArchivePath(directory ? path.slice(0, -1) : path) || this.paths.has(path)) {
      throw new Error(`Unusable path in an archive: ${JSON.stringify(path)}`);
    }
    if (this.paths.size === STORED_ZIP_MAX_ENTRIES) throw new Error('Too many files');
    this.paths.add(path);
    const name = Buffer.from(path);

    const [time, date] = this.stamp;
    // The fields the two headers of a file share, from "version needed" on.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(VERSION_NEEDED, 0);
    common.writeUInt16LE(FLAG_UTF8, 2);
    common.writeUInt16LE(time, 6);
    common.writeUInt16LE(date, 8);
    common.writeUInt32LE(checksum, 10);
    common.writeUInt32LE(size, 14);
    common.writeUInt32LE(size, 18);
    common.writeUInt16LE(name.length, 22);

    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, name]);
    const madeBy = Buffer.alloc(2);
    madeBy.writeUInt16LE(VERSION_MADE_BY);
    // Comment length, disk number and internal attributes stay 0.
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(directory ? (0o40755 << 16) | 0x10 : UNIX_FILE_ATTRIBUTES, 6);
    tail.writeUInt32LE(this.offset, 10);
    const header = Buffer.concat([Buffer.from('PK\x01\x02', 'latin1'), madeBy, common, tail, name]);

    this.central.push(header);
    this.centralBytes += header.length;
    this.offset += local.length + size;
    if (this.offset + this.centralBytes + END_BYTES > this.maxBytes) {
      throw tooLarge(`The archive would be larger than ${this.maxBytes} bytes`);
    }
    return local;
  }

  /** The directory that ends the archive. */
  *end(): Generator<Uint8Array> {
    const end = Buffer.alloc(END_BYTES);
    end.write('PK\x05\x06', 0, 'latin1');
    end.writeUInt16LE(this.central.length, 8);
    end.writeUInt16LE(this.central.length, 10);
    end.writeUInt32LE(this.centralBytes, 12);
    end.writeUInt32LE(this.offset, 16);
    yield* this.central;
    yield end;
  }
}

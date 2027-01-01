/** Course packages in tests, read the way an import reads them. */
import { crc32 } from 'node:zlib';
import type JSZip from 'jszip';
import type { PBLProjectPackage, PBLV3Reference } from '@openmaic/dsl';

import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import {
  openPackageArchive,
  type ArchiveLimits,
  type PackageArchive,
} from '@/lib/server/course-import/archive';
import { installCourseProjects, readCourseProjects } from '@/lib/server/course-import/projects';

export function openBytes(bytes: Uint8Array, limits?: ArchiveLimits): Promise<PackageArchive> {
  return openPackageArchive(
    async (start, end) => bytes.subarray(start, end),
    bytes.byteLength,
    limits,
  );
}

export async function openZip(zip: JSZip, limits?: ArchiveLimits): Promise<PackageArchive> {
  const options = { type: 'uint8array', platform: 'UNIX', compression: 'DEFLATE' } as const;
  return openBytes(await zip.generateAsync(options), limits);
}

/** Check a package's projects and install them with `install`. */
export async function importProjects(
  archive: PackageArchive,
  manifest: ClassroomManifest,
  install: (project: PBLProjectPackage) => Promise<PBLV3Reference>,
): Promise<ClassroomManifest> {
  const projects = await readCourseProjects(archive, manifest);
  return installCourseProjects(manifest, projects, install);
}

export interface ZipEntry {
  name: string;
  /** The content; compressed by the test itself where `method` says so. */
  data?: Uint8Array | string;
  method?: number;
  flags?: number;
  /** What the archive says instead of the truth. */
  size?: number;
  crc?: number;
  /** The Unix mode. */
  mode?: number;
}

/** An archive written byte by byte, for what no ZIP library would write. */
export function writeZip(entries: readonly ZipEntry[], entryCount = entries.length): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data ?? '');
    const about = Buffer.alloc(26);
    about.writeUInt16LE(20, 0);
    about.writeUInt16LE((entry.flags ?? 0) | 0x800, 2);
    about.writeUInt16LE(entry.method ?? 0, 4);
    about.writeUInt32LE(entry.crc ?? crc32(data), 10);
    about.writeUInt32LE(data.byteLength, 14);
    about.writeUInt32LE(entry.size ?? data.byteLength, 18);
    about.writeUInt16LE(name.byteLength, 22);
    files.push(Buffer.from('PK\x03\x04'), about, name, data);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 6);
    rest.writeUInt32LE(offset, 10);
    // Version 3.0, made on Unix.
    directory.push(Buffer.from('PK\x01\x02\x1e\x03'), about, rest, name);
    offset += 30 + name.byteLength + data.byteLength;
  }
  const end = Buffer.alloc(18);
  end.writeUInt16LE(entryCount, 4);
  end.writeUInt16LE(entryCount, 6);
  end.writeUInt32LE(Buffer.concat(directory).byteLength, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...files, ...directory, Buffer.from('PK\x05\x06'), end]);
}

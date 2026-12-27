/**
 * Legacy files served at `/api/classroom-media/<id>/(media|audio)/...`.
 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'fs';
import path from 'path';

import {
  CLASSROOMS_DIR,
  classroomMediaMimeType,
  isValidClassroomId,
} from '@/lib/server/classroom-storage';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { hostAllowsCourseRead } from '@/lib/server/persistence-hooks/course-read';
import { getPersistenceHooks } from '@/lib/server/persistence-hooks/registry';
import { readStageAccessIncludingDeleted } from '@/lib/server/stage-access';

export interface ClassroomMediaFile {
  path: string;
  size: number;
  contentType: string;
}

/**
 * The file, or null when there is none `reader` may read. `segments` start with
 * `media` or `audio`. Only a host that decides who reads a course needs a reader.
 */
export async function findClassroomMedia(
  classroomId: string,
  segments: readonly string[],
  reader: OwnerPrincipal | string | undefined,
): Promise<ClassroomMediaFile | null> {
  if (
    !isValidClassroomId(classroomId) ||
    segments.length < 2 ||
    (segments[0] !== 'media' && segments[0] !== 'audio') ||
    segments.some((part) => !part || part === '.' || part.includes('..') || /[/\\\0]/.test(part))
  ) {
    return null;
  }

  // Media reads are capability-by-id. Only a tombstone revokes that
  // capability, or a host that refuses the course; legacy media folders may
  // have no database row, and then no owner to ask the host about.
  const access = await readStageAccessIncludingDeleted(classroomId);
  if (
    access !== null &&
    (access.deletedAt !== null ||
      !(await hostAllowsCourseRead(reader, { courseId: classroomId, ownerId: access.ownerId })))
  ) {
    return null;
  }
  const fetchMedia = access && segments.length === 2 && getPersistenceHooks().courses?.fetchMedia;
  // The configured root may be a symlink. Keep the course id outside realpath
  // so a linked course cannot redefine the boundary for its files.
  let root: string;
  try {
    root = await fs.realpath(CLASSROOMS_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!fetchMedia) return null;
    await fs.mkdir(CLASSROOMS_DIR, { recursive: true });
    root = await fs.realpath(CLASSROOMS_DIR);
  }
  const base = path.join(root, classroomId);
  const target = path.join(base, ...segments);
  if (!fetchMedia) return (await onDisk(base, target)) ?? null;

  // Share the lookup only after each reader has passed the access check.
  const pending = lookups.get(target);
  if (pending) return pending;
  const lookup = async () => {
    const local = await onDisk(base, target);
    if (local !== undefined) return local;

    const folder = path.dirname(target);
    // Check the course directory before creating anything under it.
    await fs.mkdir(base, { recursive: true });
    if ((await fs.realpath(base)) !== base) return null;
    await fs.mkdir(folder, { recursive: true });
    if (!(await fs.realpath(folder)).startsWith(base + path.sep)) return null;
    const destination = path.join(folder, `.${randomUUID()}.tmp`);
    try {
      if (!(await fetchMedia({ courseId: classroomId, segments, destination }))) return null;
      await fs.rename(destination, target);
    } finally {
      await fs.rm(destination, { force: true });
    }
    return (await onDisk(base, target)) ?? null;
  };
  const result = lookup().finally(() => lookups.delete(target));
  lookups.set(target, result);
  return result;
}

// Next can load separate copies of this module for different routes.
const LOOKUPS = Symbol.for('openmaic.classroom-media.lookups');
const shared = globalThis as typeof globalThis & {
  [LOOKUPS]?: Map<string, Promise<ClassroomMediaFile | null>>;
};
const lookups = (shared[LOOKUPS] ??= new Map<string, Promise<ClassroomMediaFile | null>>());

// Only ENOENT (undefined) allows a fetch. A rejected path (null) does not.
async function onDisk(
  base: string,
  target: string,
): Promise<ClassroomMediaFile | null | undefined> {
  try {
    // Resolve symlinks and verify the real path stays within the classroom dir.
    const file = await fs.realpath(target);
    if (!file.startsWith(base + path.sep)) return null;
    const stat = await fs.stat(file);
    if (!stat.isFile()) return null;
    const contentType =
      classroomMediaMimeType(path.extname(file).toLowerCase()) ?? 'application/octet-stream';
    return { path: file, size: stat.size, contentType };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

const ADDRESS = /^\/api\/classroom-media\/([^/]+)\/(media|audio)\/([^/]+)$/;

/**
 * The file a course names by `address`: relative, or absolute on whatever origin
 * the app had when the address was written. Null for any other address.
 */
export async function classroomMediaAt(
  address: string,
  reader: OwnerPrincipal | string,
  sourceCourseId?: string,
): Promise<ClassroomMediaFile | null> {
  if (!address.includes('/api/classroom-media/')) return null;
  try {
    const match = ADDRESS.exec(new URL(address, 'http://localhost').pathname);
    if (!match) return null;
    const [classroomId, folder, name] = match.slice(1).map(decodeURIComponent) as [
      string,
      string,
      string,
    ];
    if (sourceCourseId !== undefined && classroomId !== sourceCourseId) return null;
    return findClassroomMedia(classroomId, [folder, name], reader);
  } catch (error) {
    // Not a readable address.
    if (error instanceof URIError || error instanceof TypeError) return null;
    throw error;
  }
}

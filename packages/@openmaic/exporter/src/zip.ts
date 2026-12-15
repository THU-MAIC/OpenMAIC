import JSZip from 'jszip';
import type { ClassroomManifest } from './classroom-zip-types.js';
import { isSafeArchivePath } from './standalone-html/stored-zip.js';

export * from './classroom-manifest.js';
export * from './classroom-zip-types.js';
export * from './standalone-html/stored-zip.js';

/** Write a portable classroom manifest and the payloads already resolved by the caller. */
export async function exportClassroomZip(
  manifest: ClassroomManifest,
  files: ReadonlyMap<string, Blob> = new Map(),
): Promise<Blob> {
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  for (const [path, blob] of files) {
    if (path === 'manifest.json' || !isSafeArchivePath(path)) {
      throw new Error(`Classroom ZIP: unusable file path ${JSON.stringify(path)}`);
    }
    zip.file(path, typeof blob.arrayBuffer === 'function' ? await blob.arrayBuffer() : blob);
  }
  return zip.generateAsync({ type: 'blob' });
}

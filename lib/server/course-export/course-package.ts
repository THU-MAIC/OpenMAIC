/**
 * The course package (`.maic.zip`): `manifest.json` and the files it names, as
 * `lib/server/course-import` reads them. The media comes first, one file in
 * memory at a time, and the manifest last.
 */
import { ARCHIVE_LIMITS, MANIFEST_PATH } from '@/lib/server/course-import/archive';
import { IMPORT_PACKAGE_MAX_BYTES } from '@/runtime/contract/schema/imports';

import { tooLarge } from './errors';
import { courseFiles } from './files';
import { interactivePages } from './interactive';
import { packageProjects } from './projects';
import type { ExportContext, ExportFile } from './runner';
import { courseSnapshot } from './snapshot';
import { StoredZipWriter } from './stored-zip';

export async function* coursePackage(context: ExportContext): ExportFile {
  const { ownerId, courseId, signal, progress } = context;
  const course = await courseFiles(context);
  const pages = interactivePages(ownerId, signal);
  try {
    const { manifest, files, missing } = await courseSnapshot(context, course, pages, {
      playback: true,
      audioElements: true,
    });
    // A package that could not be imported again is refused here, not there.
    for (const [path, { bytes }] of files) {
      if (bytes > ARCHIVE_LIMITS.fileBytes) throw tooLarge(`${path} has ${bytes} bytes`);
    }
    const total = [...files.values()].reduce((sum, { bytes }) => sum + bytes, 0);
    if (total > IMPORT_PACKAGE_MAX_BYTES) throw tooLarge(`The media has ${total} bytes`);

    const zip = new StoredZipWriter(IMPORT_PACKAGE_MAX_BYTES);
    let done = 0;
    for (const [path, file] of files) {
      yield* zip.file(path, await file.read());
      done += file.bytes;
      await progress(done / total);
    }
    for (const [path, text] of await packageProjects(ownerId, courseId, manifest)) {
      yield* zip.file(path, Buffer.from(text));
    }
    const text = Buffer.from(JSON.stringify(manifest, null, 2));
    if (text.byteLength > ARCHIVE_LIMITS.manifestBytes) {
      throw tooLarge(`The pages have ${text.byteLength} bytes`);
    }
    yield* zip.file(MANIFEST_PATH, text);
    yield* zip.end();
    return {
      notices: { missingMedia: missing.size, unavailableHosts: [...pages.unavailableHosts].sort() },
    };
  } finally {
    course.close();
    pages.close();
  }
}

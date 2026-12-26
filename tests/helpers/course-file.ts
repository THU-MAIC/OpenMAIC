/**
 * Makes the file of a course export without a database, a network or the built
 * player. A test that uses it mocks three modules with what is here:
 *
 *   vi.mock('@/lib/server/course-export/assets', async () => (await import('../helpers/course-file')).assets);
 *   vi.mock('@/lib/server/course-export/public-files', async (original) =>
 *     (await import('../helpers/course-file')).publicFilesModule(await original()));
 */
import type { ExportContext, ExportFile, ExportResult } from '@/lib/server/course-export/runner';
import type { Scene, Stage } from '@/lib/types/stage';
import type { StartExportBody } from '@/runtime/contract/schema/exports';

interface Stored {
  mime: string;
  bytes: Uint8Array;
}

/** The asset store, by reference, and the web, by address. */
export const stored = new Map<string, Stored>();
export const online = new Map<string, Stored>();
/** Every address asked for, in order. */
export const fetched: string[] = [];

export const assets = {
  courseAssets: async () => ({
    async identify(ref: string) {
      const asset = stored.get(ref);
      return asset ? { mime: asset.mime, bytes: asset.bytes.byteLength } : null;
    },
    read: async (ref: string) => stored.get(ref)?.bytes ?? null,
  }),
};

export const publicFilesModule = (original: object) => ({
  ...original,
  publicFiles: () => ({
    async fetch(url: string) {
      fetched.push(url);
      const file = online.get(url);
      if (!file) return new Response(null, { status: 404 });
      return new Response(new Uint8Array(file.bytes), { headers: { 'content-type': file.mime } });
    },
    close() {},
  }),
});

export async function courseFile(
  make: (context: ExportContext) => ExportFile,
  {
    stage = { id: 'stage-1', name: 'Course', createdAt: 0, updatedAt: 0 } as Stage,
    scenes,
    name = 'course.bin',
    options = {},
  }: {
    stage?: Stage;
    scenes: readonly Scene[];
    name?: string;
    options?: Partial<StartExportBody>;
  },
): Promise<ExportResult & { bytes: Buffer }> {
  const file = make({
    ownerId: 'owner',
    courseId: stage.id,
    source: { stage, scenes: scenes as never },
    options: { format: 'pptx', ...options },
    name,
    signal: new AbortController().signal,
    progress: async () => {},
  });
  const pieces: Uint8Array[] = [];
  for (;;) {
    const next = await file.next();
    if (next.done) return { ...next.value, bytes: Buffer.concat(pieces) };
    pieces.push(next.value);
  }
}

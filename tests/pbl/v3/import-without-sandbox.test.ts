import { PGlite } from '@electric-sql/pglite';
import JSZip from 'jszip';
import { afterEach, expect, it, vi } from 'vitest';
import type { PBLV3Reference } from '@openmaic/dsl';
import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
vi.mock('server-only', () => ({}));

import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { packageProjects } from '@/lib/server/course-export/projects';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { packageBuiltin } from '@/lib/server/pbl-v3/project-package';
import { installProjectPackage } from '@/lib/server/pbl-v3/project-resolver';
import { importProjects, openZip } from '../../import/_package';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function courseDocument(id: string, ref: PBLV3Reference) {
  return {
    stage: { id, name: id, createdAt: 1, updatedAt: 1 },
    scenes: [
      {
        id: `${id}-scene`,
        stageId: id,
        type: 'pbl' as const,
        title: 'Project',
        order: 0,
        content: { type: 'pbl' as const, projectV3: ref },
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  };
}

it('round-trips a classroom with a project for an anonymous owner while the sandbox is off', async () => {
  vi.stubEnv('ASSET_S3_BUCKET', '');
  vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
  vi.stubEnv('DATABASE_URL', 'postgres://import-without-sandbox');
  const db = new PGlite();
  await db.waitReady;
  const pool = {
    query: (text: string, params?: unknown[]) => db.query(text, params),
    on() {},
    connect: async () => ({
      query: (text: string, params?: unknown[]) => db.query(text, params),
      release() {},
    }),
    end: async () => {},
  };
  try {
    await getServerPersistenceProvider(process.env.DATABASE_URL!, () => pool as never);
    const bundle = packageBuiltin(installedProject({ id: 'greeting-python', version: '1.0.0' }));
    const zip = new JSZip();
    for (const [path, text] of Object.entries(bundle.files))
      zip.file(`${bundle.entry.root}/${path}`, text);
    const packaged = {
      id: bundle.entry.id,
      version: bundle.entry.version,
      packageId: bundle.entry.checksum,
    };
    const manifest: ClassroomManifest = {
      formatVersion: 2,
      requiredCapabilities: ['pbl-v3-projects@1'],
      exportedAt: '',
      appVersion: '',
      agents: [],
      mediaIndex: {},
      stage: { name: 'Imported', createdAt: 1, updatedAt: 1 },
      pblProjects: [bundle.entry],
      scenes: [
        {
          type: 'pbl',
          title: 'Project',
          order: 0,
          content: { type: 'pbl', projectV3: packaged },
        },
      ],
    };
    // Import: the zip's project becomes an owned, pinned asset the classroom can publish.
    const imported = await importProjects(await openZip(zip), manifest, (project) =>
      installProjectPackage('anonymous-importer', project),
    );
    const installed = (imported.scenes[0].content as { projectV3: PBLV3Reference }).projectV3;
    expect(installed).toMatchObject({ checksum: bundle.entry.checksum });
    expect(installed.assetId).toBeTruthy();
    const courses = await getOwnerScopedDocumentStore('anonymous-importer');
    await courses.createDocument(courseDocument('imported', installed));
    await expect(courses.loadDocument('imported')).resolves.toBeTruthy();

    // Re-export: nothing about the course was lost by not being able to run it.
    const exported: ClassroomManifest = {
      ...structuredClone(imported),
      pblProjects: undefined,
    };
    const files = await packageProjects('anonymous-importer', 'imported', exported);
    expect(exported.pblProjects?.[0]?.checksum).toBe(bundle.entry.checksum);
    expect(files.size).toBe(Object.keys(bundle.files).length);

    // Another owner gets neither the classroom's project nor one pinned from its own course.
    const pinned = (): ClassroomManifest => ({
      ...structuredClone(manifest),
      pblProjects: undefined,
      scenes: [
        {
          type: 'pbl',
          title: 'Project',
          order: 0,
          content: { type: 'pbl', projectV3: installed },
        },
      ],
    });
    const unavailable = expect.objectContaining({ code: 'EXPORT_PROJECT_UNAVAILABLE' });
    await expect(packageProjects('anonymous-other', 'imported', pinned())).rejects.toEqual(
      unavailable,
    );
    const foreignCourses = await getOwnerScopedDocumentStore('anonymous-other');
    await foreignCourses.createDocument(
      courseDocument('foreign', { id: bundle.entry.id, version: bundle.entry.version }),
    );
    await expect(packageProjects('anonymous-other', 'foreign', pinned())).rejects.toEqual(
      unavailable,
    );
  } finally {
    await db.close();
  }
}, 60_000);

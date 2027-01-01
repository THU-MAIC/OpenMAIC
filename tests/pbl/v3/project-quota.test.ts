import { afterEach, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import JSZip from 'jszip';
import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';

vi.mock('server-only', () => ({}));
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { packageBuiltin } from '@/lib/server/pbl-v3/project-package';
import { installProjectPackage } from '@/lib/server/pbl-v3/project-resolver';
import { importProjects, openZip } from '../../import/_package';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('refuses a project the storage has no room for, and stores nothing of it', async () => {
  vi.stubEnv('ASSET_QUOTA_BYTES', '1');
  vi.stubEnv('ASSET_S3_BUCKET', '');
  vi.stubEnv('DATABASE_URL', 'postgres://project-quota-regression');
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
    const archive = await openZip(zip);
    const manifest: ClassroomManifest = {
      formatVersion: 2,
      requiredCapabilities: ['pbl-v3-projects@1'],
      exportedAt: '',
      appVersion: '',
      agents: [],
      mediaIndex: {},
      stage: { name: 'Quota test', createdAt: 1, updatedAt: 1 },
      pblProjects: [bundle.entry],
      scenes: [
        {
          type: 'pbl',
          title: 'Project',
          order: 0,
          content: {
            type: 'pbl',
            projectV3: {
              id: bundle.entry.id,
              version: bundle.entry.version,
              packageId: bundle.entry.checksum,
            },
          },
        },
      ],
    };
    await expect(
      importProjects(archive, manifest, (project) => installProjectPackage('quota-owner', project)),
    ).rejects.toMatchObject({
      code: 'ASSET_QUOTA_EXCEEDED',
      status: 507,
      message: 'Storage is full. Free storage space before importing this project.',
    });
    expect((await db.query('SELECT 1 FROM asset_entries')).rows).toHaveLength(0);
    expect((await db.query('SELECT 1 FROM pbl_project_installations')).rows).toHaveLength(0);
  } finally {
    await db.close();
  }
}, 30_000);

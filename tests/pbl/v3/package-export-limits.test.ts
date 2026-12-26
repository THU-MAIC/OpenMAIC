import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PBLProjectPackage, PBLV3Reference } from '@openmaic/dsl';
import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';

vi.mock('server-only', () => ({}));
const resolver = vi.hoisted(() => ({ exportProjectPackage: vi.fn() }));
vi.mock('@/lib/server/pbl-v3/project-resolver', () => ({
  exportProjectPackage: resolver.exportProjectPackage,
  bindPackageReferences: vi.fn(),
}));

import { packageProjects } from '@/lib/server/course-export/projects';
import { PROJECT_LIMITS } from '@/lib/pbl/v3/package-policy';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import {
  indexProjectFiles,
  packageBuiltin,
  validateProjectPackage,
} from '@/lib/server/pbl-v3/project-package';

const template = packageBuiltin(installedProject({ id: 'greeting-python', version: '1.0.0' }));
function project(id: string, fileCount = 0, largeFiles = 0): PBLProjectPackage {
  const files = { ...template.files };
  const descriptor = JSON.parse(files['project.json']);
  descriptor.id = descriptor.definition.id = id;
  files['project.json'] = JSON.stringify(descriptor);
  for (let i = 0; i < largeFiles; i++)
    files[`docs/large-${i}.md`] = 'x'.repeat(PROJECT_LIMITS.fileBytes);
  for (let i = 0; Object.keys(files).length < fileCount; i++) files[`docs/file-${i}.md`] = '';
  const bundle = indexProjectFiles(id, template.entry.version, files);
  // Every project is valid in isolation; only the classroom aggregate can exceed its budget.
  validateProjectPackage(bundle);
  return bundle;
}
function reference(bundle: PBLProjectPackage): PBLV3Reference {
  return { id: bundle.entry.id, version: bundle.entry.version };
}
function manifest(refs: PBLV3Reference[]): ClassroomManifest {
  return {
    formatVersion: 1,
    exportedAt: '',
    appVersion: '',
    stage: { name: 'Export limits', createdAt: 0, updatedAt: 0 },
    agents: [],
    mediaIndex: {},
    scenes: refs.map((ref, order) => ({
      type: 'pbl',
      title: 'Project',
      order,
      content: { type: 'pbl', projectV3: ref },
    })),
  };
}
afterEach(() => {
  resolver.exportProjectPackage.mockReset();
  vi.restoreAllMocks();
});

const refused = expect.objectContaining({ code: 'EXPORT_PROJECT_UNAVAILABLE' });

describe('classroom export resource limits', () => {
  it.each(['files', 'bytes', 'projects'] as const)('rejects aggregate %s', async (limit) => {
    const projects =
      limit === 'projects'
        ? Array.from({ length: PROJECT_LIMITS.projects + 1 }, (_, i) => project(`course-${i}`))
        : [
            project('course-a', limit === 'files' ? 257 : 0, limit === 'bytes' ? 9 : 0),
            project('course-b', limit === 'files' ? 257 : 0, limit === 'bytes' ? 9 : 0),
          ];
    const byId = new Map(projects.map((bundle) => [bundle.entry.id, bundle]));
    resolver.exportProjectPackage.mockImplementation(
      async (_ownerId: string, _stageId: string, ref: PBLV3Reference) => byId.get(ref.id),
    );
    const refs = projects.map(reference);
    await expect(packageProjects('owner', 'classroom', manifest(refs))).rejects.toEqual(refused);
    expect(resolver.exportProjectPackage).toHaveBeenCalledWith('owner', 'classroom', refs[0]);
  });

  it('counts shared content once across built-in, installed and repeated scene references', async () => {
    const bundle = project('shared-course', 257, 9);
    const builtin = reference(bundle),
      installed = { ...builtin, assetId: 'installed-course', checksum: bundle.entry.checksum };
    resolver.exportProjectPackage.mockResolvedValue(bundle);
    const classroom = manifest([builtin, installed, builtin]);
    const files = await packageProjects('owner', 'classroom', classroom);
    // Every distinct pin is authorized.
    expect(resolver.exportProjectPackage).toHaveBeenCalledTimes(2);
    expect(classroom.pblProjects).toEqual([bundle.entry]);
    expect(files.size).toBe(257);
    for (const scene of classroom.scenes)
      expect(scene.content).toEqual({
        type: 'pbl',
        projectV3: { ...builtin, packageId: bundle.entry.checksum },
      });
  });

  it('reads a project once for all its references, up to the scene bound', async () => {
    const bundle = project('shared-large-course', 0, 9);
    resolver.exportProjectPackage.mockResolvedValue(bundle);
    const refs = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ ...reference(bundle), extra: index }));
    await packageProjects('owner', 'classroom', manifest(refs(PROJECT_LIMITS.scenes)));
    expect(resolver.exportProjectPackage).toHaveBeenCalledOnce();
    await expect(
      packageProjects('owner', 'classroom', manifest(refs(PROJECT_LIMITS.scenes + 1))),
    ).rejects.toEqual(refused);
    expect(resolver.exportProjectPackage).toHaveBeenCalledOnce();
  });
});

/**
 * The PBL projects of a course, for its package: each once, however many pages
 * use it. Only the owner of the course may take them along.
 */
import { isPBLV3Reference, type PBLProjectPackage, type PBLV3Reference } from '@openmaic/dsl';

import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import { projectScenes, requiredCapabilities } from '@/lib/pbl/v3/classroom-packages';
import { PROJECT_LIMITS, projectResourcesWithinLimits } from '@/lib/pbl/v3/package-policy';
import { exportProjectPackage } from '@/lib/server/pbl-v3/project-resolver';
import { JobFailure } from '@/lib/server/render-queue/job-errors';
import { SandboxError } from '@/lib/sandbox/errors';

const unavailable = (message: string) => new JobFailure('EXPORT_PROJECT_UNAVAILABLE', message);

/** Bind the pages of `manifest` to their projects, and answer the projects' files by path. */
export async function packageProjects(
  ownerId: string,
  courseId: string,
  manifest: ClassroomManifest,
): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const scenes = projectScenes(manifest);
  if (scenes.length === 0) return files;
  if (scenes.length > PROJECT_LIMITS.scenes) throw unavailable('Too many project pages');
  const byRef = new Map<string, PBLProjectPackage>();
  const byChecksum = new Map<string, PBLProjectPackage>();
  for (const scene of scenes) {
    const content = scene.content as { type: 'pbl'; projectV3: PBLV3Reference };
    const ref = content.projectV3;
    if (!isPBLV3Reference(ref)) throw unavailable('Invalid project reference');
    const key = JSON.stringify([ref.id, ref.version, ref.assetId, ref.checksum, ref.packageId]);
    let project = byRef.get(key);
    if (!project) {
      try {
        project = await exportProjectPackage(ownerId, courseId, ref);
      } catch (error) {
        if (!(error instanceof SandboxError)) throw error;
        throw unavailable(error.message);
      }
      byRef.set(key, project);
      byChecksum.set(project.entry.checksum, project);
      if (!projectResourcesWithinLimits([...byChecksum.values()].map(({ entry }) => entry))) {
        throw unavailable('The projects are too large for a course package');
      }
    }
    const { id, version, checksum } = project.entry;
    scene.content = { ...content, projectV3: { id, version, packageId: checksum } };
  }
  const projects = [...byChecksum.values()];
  manifest.pblProjects = projects.map(({ entry }) => entry);
  manifest.formatVersion = 2;
  manifest.requiredCapabilities = requiredCapabilities(projects);
  for (const { entry, files: contents } of projects) {
    for (const [name, text] of Object.entries(contents)) files.set(`${entry.root}/${name}`, text);
  }
  return files;
}

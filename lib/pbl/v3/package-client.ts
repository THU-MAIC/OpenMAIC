/** The browser's export of a classroom's PBL projects. The import is on the server. */
import { readPblJson } from '@/lib/pbl/v3/response';
import { isPBLV3Reference, type PBLProjectPackage, type PBLV3Reference } from '@openmaic/dsl';
import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import { projectScenes, requiredCapabilities } from './classroom-packages';
import { PROJECT_LIMITS, projectResourcesWithinLimits } from './package-policy';

async function call(body: unknown) {
  const response = await fetch('/api/pbl/v3/packages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-openmaic-sandbox': '1' },
    body: JSON.stringify(body),
  });
  const result = await readPblJson(response);
  if (!response.ok)
    throw Object.assign(new Error(result.error?.message ?? 'Project resource operation failed.'), {
      code: result.error?.code,
      status: response.status,
    });
  return result;
}
export async function attachClassroomProjects(
  stageId: string,
  manifest: ClassroomManifest,
  files: Map<string, Blob>,
) {
  const scenes = projectScenes(manifest);
  if (!scenes.length) return;
  if (scenes.length > PROJECT_LIMITS.scenes)
    throw new Error('Classroom project scenes exceed the export limit.');
  const refs = [
    ...new Map(
      scenes.map((s) => {
        const ref = (s.content as { projectV3: PBLV3Reference }).projectV3;
        return [JSON.stringify(ref), ref] as const;
      }),
    ).values(),
  ];
  if (refs.length > PROJECT_LIMITS.scenes || !refs.every(isPBLV3Reference))
    throw new Error('Invalid or excessive PBL project references.');
  const { projects, projectIndexes }: { projects: PBLProjectPackage[]; projectIndexes?: number[] } =
    await call({
      action: 'export',
      stageId,
      refs,
    });
  // Older servers return one project per reference; current servers deduplicate the payload.
  const indexes = projectIndexes ?? refs.map((_, index) => index);
  if (
    !Array.isArray(projects) ||
    !Array.isArray(indexes) ||
    indexes.length !== refs.length ||
    (projectIndexes === undefined && projects.length !== refs.length) ||
    indexes.some((index) => !Number.isInteger(index) || index < 0 || index >= projects.length)
  )
    throw new Error('Incomplete project export.');
  if (!projectResourcesWithinLimits(projects.map(({ entry }) => entry)))
    throw new Error('Classroom project resource limit exceeded.');
  const byRef = new Map(refs.map((ref, i) => [JSON.stringify(ref), projects[indexes[i]]]));
  manifest.pblProjects = [...new Map(projects.map((p) => [p.entry.checksum, p.entry])).values()];
  manifest.formatVersion = 2;
  manifest.requiredCapabilities = requiredCapabilities(projects);
  for (const scene of scenes) {
    const content = scene.content as { type: 'pbl'; projectV3: PBLV3Reference };
    const { entry } = byRef.get(JSON.stringify(content.projectV3))!;
    scene.content = {
      ...content,
      projectV3: { id: entry.id, version: entry.version, packageId: entry.checksum },
    };
  }
  for (const project of projects)
    for (const [name, text] of Object.entries(project.files))
      files.set(
        `${project.entry.root}/${name}`,
        new Blob([text], { type: 'text/plain;charset=utf-8' }),
      );
}

import 'server-only';
import { isPBLV3Reference, type PBLV3Reference, type PBLProjectPackage } from '@openmaic/dsl';

import type { ServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { sandboxInvalid } from '@/lib/sandbox/errors';
import { getPersistenceHooks } from '@/lib/server/persistence-hooks/registry';
import { validateProjectPackage } from '@/lib/server/pbl-v3/project-package';
import { PROJECT_LIMITS, projectResourcesWithinLimits } from '@/lib/pbl/v3/package-policy';
import {
  exportProjectPackage,
  installProjectPackage,
  bindPackageReferences,
} from '@/lib/server/pbl-v3/project-resolver';

export async function exportProjectPackages(ownerId: string, stageId: unknown, refs: unknown) {
  if (
    typeof stageId !== 'string' ||
    !Array.isArray(refs) ||
    refs.length > PROJECT_LIMITS.scenes ||
    !refs.every(isPBLV3Reference)
  )
    throw sandboxInvalid('A classroom and valid project references are required.');
  const projects = [];
  const projectIndexes = [];
  const byReference = new Map<string, number>();
  const byChecksum = new Map<string, number>();
  for (const ref of refs as PBLV3Reference[]) {
    const key = JSON.stringify([ref.id, ref.version, ref.assetId, ref.checksum, ref.packageId]);
    let index = byReference.get(key);
    if (index === undefined) {
      // Authorize every distinct pin, but serialize shared content only once.
      const project = await exportProjectPackage(ownerId, stageId, ref);
      index = byChecksum.get(project.entry.checksum);
      if (index === undefined) {
        index = projects.length;
        projects.push(project);
        byChecksum.set(project.entry.checksum, index);
      }
      byReference.set(key, index);
    }
    projectIndexes.push(index);
    if (!projectResourcesWithinLimits(projects.map(({ entry }) => entry)))
      throw sandboxInvalid('Classroom project resource limit exceeded.');
  }
  return { projects, projectIndexes };
}

export function prepareProjectPackages(projectsInput: unknown, scenes: unknown) {
  if (
    !Array.isArray(projectsInput) ||
    !projectsInput.length ||
    projectsInput.length > PROJECT_LIMITS.projects ||
    !Array.isArray(scenes)
  )
    throw sandboxInvalid('Project packages and their scene bindings are required.');
  if (
    !scenes.length ||
    scenes.length > PROJECT_LIMITS.scenes ||
    scenes.some(
      (s) =>
        !s ||
        s.content?.type !== 'pbl' ||
        !isPBLV3Reference(s.content.projectV3) ||
        !s.content.projectV3.packageId,
    )
  )
    throw sandboxInvalid('Valid packaged PBL scene bindings are required.');
  const projects = projectsInput.map((input) => validateProjectPackage(input).bundle);
  const refs = new Map(
    projects.map(({ entry }) => [entry.checksum, { id: entry.id, version: entry.version }]),
  );
  if (refs.size !== projects.length) throw sandboxInvalid('Project packages must be deduplicated.');
  bindPackageReferences(scenes, refs);
  const used = new Set(
    scenes.flatMap((s) =>
      s?.content?.projectV3?.packageId ? [s.content.projectV3.packageId] : [],
    ),
  );
  if (used.size !== projects.length)
    throw sandboxInvalid('Unreferenced project resources are not permitted.');
  if (!projectResourcesWithinLimits(projects.map(({ entry }) => entry)))
    throw sandboxInvalid('Classroom project resource limit exceeded.');
  return projects;
}

export function admitProjectPackages(
  principal: OwnerPrincipal,
  request: Pick<Request, 'headers' | 'method' | 'url'>,
) {
  // Not gated on sandbox access: importing or exporting a classroom must keep its projects on
  // an installation that cannot run them. Installing stores inert template bytes, so it is an
  // upload like the classroom's media: the same admission and owner quota, and reclaimed
  // unless a document references it. Running one needs SandboxService.forOwner.
  return getPersistenceHooks().beforeAssetAllocate?.(principal, {
    operation: 'create',
    method: request.method,
    url: request.url,
    headers: request.headers,
  });
}

export async function installProjectPackages(
  ownerId: string,
  projects: PBLProjectPackage[],
  persistence?: ServerPersistenceProvider,
) {
  // In a single transaction, acquire the per-package locks in a stable
  // order, but preserve the archive order in the answer.
  const references: PBLV3Reference[] = [];
  const ordered = projects.map((project, index) => ({ project, index }));
  if (persistence)
    ordered.sort((a, b) => a.project.entry.checksum.localeCompare(b.project.entry.checksum));
  for (const { project, index } of ordered) {
    references[index] = persistence
      ? await installProjectPackage(ownerId, project, persistence)
      : await installProjectPackage(ownerId, project);
  }
  return { references };
}

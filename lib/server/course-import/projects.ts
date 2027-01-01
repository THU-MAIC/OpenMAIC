/**
 * The PBL projects of a course package: read and checked against the
 * package's own index, then installed as assets of the owner. Installing keeps
 * the project's files and runs nothing, so it needs no sandbox.
 */
import {
  isPBLV3Reference,
  PBL_PROJECT_PACKAGE_CAPABILITY,
  type PBLProjectPackage,
  type PBLProjectPackageEntry,
  type PBLV3Reference,
} from '@openmaic/dsl';

import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import {
  KNOWN_PACKAGE_CAPABILITIES,
  projectScenes,
  requiredCapabilities,
} from '@/lib/pbl/v3/classroom-packages';
import { PROJECT_LIMITS, safeProjectPath } from '@/lib/pbl/v3/package-policy';
import { validateProjectPackage } from '@/lib/server/pbl-v3/project-package';
import { bindPackageReferences } from '@/lib/server/pbl-v3/project-resolver';

import type { PackageArchive } from './archive';
import { ImportFailure } from './failure';

const invalid = (message: string) => new ImportFailure('IMPORT_INVALID_COURSE', message);
const unsupported = (message: string) => new ImportFailure('IMPORT_UNSUPPORTED_VERSION', message);

/** Whether this version reads a package written this way. */
export function checkPackageCompatibility(manifest: ClassroomManifest): void {
  if (![1, 2].includes(manifest.formatVersion)) {
    throw unsupported(`Unsupported classroom format version: ${manifest.formatVersion}`);
  }
  const { requiredCapabilities: required = [], pblProjects: projects = [] } = manifest;
  if (!Array.isArray(required) || !required.every((name) => KNOWN_PACKAGE_CAPABILITIES.has(name))) {
    throw unsupported('The package requires a capability this version does not have');
  }
  if (!Array.isArray(projects) || projects.length > PROJECT_LIMITS.projects) {
    throw invalid('Invalid or excessive project package index');
  }
  if (
    projects.length > 0 &&
    (manifest.formatVersion !== 2 || !required.includes(PBL_PROJECT_PACKAGE_CAPABILITY))
  ) {
    throw invalid(`Project packages require classroom v2 and ${PBL_PROJECT_PACKAGE_CAPABILITY}`);
  }
}

/** Read the projects the manifest lists: exactly the files their indexes name. */
export async function readPackagedProjects(
  archive: PackageArchive,
  entries: readonly PBLProjectPackageEntry[],
): Promise<PBLProjectPackage[]> {
  const paths = new Set<string>();
  let total = 0;
  for (const entry of entries) {
    if (
      !entry ||
      !/^[a-f0-9]{64}$/.test(entry.checksum) ||
      entry.root !== `pbl/${entry.checksum}` ||
      entry.entrypoint !== 'project.json' ||
      !entry.files ||
      typeof entry.files !== 'object'
    ) {
      throw invalid('Invalid project file index');
    }
    for (const [name, info] of Object.entries(entry.files)) {
      const path = `${entry.root}/${name}`;
      if (
        !safeProjectPath(name) ||
        !info ||
        !Number.isSafeInteger(info.size) ||
        info.size < 0 ||
        info.size > PROJECT_LIMITS.fileBytes ||
        !/^[a-f0-9]{64}$/.test(info.sha256)
      ) {
        throw invalid(`Invalid project file index: ${name}`);
      }
      if (paths.has(path)) throw invalid(`Duplicate project resource: ${path}`);
      paths.add(path);
      total += info.size;
      if (paths.size > PROJECT_LIMITS.files || total > PROJECT_LIMITS.bytes) {
        throw invalid('The project resources exceed the import limit');
      }
      if (archive.files.get(path) !== info.size) {
        throw invalid(`Missing or resized project resource: ${path}`);
      }
    }
  }
  for (const path of archive.files.keys()) {
    if (path.startsWith('pbl/') && !paths.has(path)) {
      throw invalid(`Unindexed project resource: ${path}`);
    }
  }
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const projects: PBLProjectPackage[] = [];
  for (const entry of entries) {
    const files: Record<string, string> = {};
    for (const name of Object.keys(entry.files)) {
      files[name] = text.decode(await archive.read(`${entry.root}/${name}`));
    }
    projects.push({ entry, files });
  }
  return projects;
}

/** Everything about the projects that can be judged before one is stored. */
export async function readCourseProjects(
  archive: PackageArchive,
  manifest: ClassroomManifest,
): Promise<PBLProjectPackage[]> {
  checkPackageCompatibility(manifest);
  const scenes = projectScenes(manifest);
  const entries = manifest.pblProjects ?? [];
  if (entries.length === 0) {
    // A project of the installation itself has neither an asset nor a package.
    const missing = scenes.some((scene) => {
      const ref = (scene.content as { projectV3: PBLV3Reference }).projectV3;
      return !isPBLV3Reference(ref) || ref.assetId || ref.packageId;
    });
    if (missing || (manifest.formatVersion === 2 && scenes.length > 0)) {
      throw invalid('PBL scenes are missing their project resources');
    }
    return [];
  }
  if (scenes.length > PROJECT_LIMITS.scenes) throw invalid('Too many project scenes');
  const read = await readPackagedProjects(archive, entries);
  const undeclared = requiredCapabilities(read, true).find(
    (capability) => !manifest.requiredCapabilities?.includes(capability),
  );
  if (undeclared) throw invalid(`The project packages require ${undeclared}`);
  const projects = read.map((project) => validateProjectPackage(project).bundle);
  const refs = new Map(
    projects.map(({ entry }) => [entry.checksum, { id: entry.id, version: entry.version }]),
  );
  if (refs.size !== projects.length) throw invalid('A project package is in it twice');
  bindPackageReferences(scenes, refs);
  const used = new Set(
    scenes.map((scene) => (scene.content as { projectV3: PBLV3Reference }).projectV3.packageId),
  );
  if (used.size !== projects.length) throw invalid('A project package belongs to no scene');
  return projects;
}

/** Install the projects and answer the manifest with its scenes bound to them. */
export async function installCourseProjects(
  manifest: ClassroomManifest,
  projects: readonly PBLProjectPackage[],
  install: (project: PBLProjectPackage) => Promise<PBLV3Reference>,
): Promise<ClassroomManifest> {
  if (projects.length === 0) return manifest;
  const refs = new Map<string, PBLV3Reference>();
  for (const project of projects) refs.set(project.entry.checksum, await install(project));
  return { ...manifest, scenes: bindPackageReferences(manifest.scenes, refs) };
}

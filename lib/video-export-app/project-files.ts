import { assetUrl, type EmittedProject } from '@/lib/video-export';

interface PackageOptions {
  /** Load one app-local vendored binary. Injectable for deterministic unit tests. */
  loadVendorAsset?: (sourceUrl: string) => Promise<Blob>;
}

async function loadVendorAsset(sourceUrl: string): Promise<Blob> {
  const res = await fetch(sourceUrl);
  if (!res.ok) throw new Error(`Failed to load vendored export asset ${sourceUrl} (${res.status})`);
  return res.blob();
}

/** Keep source files disk-backed. The render service writes the project
 * directly to its working directory or streams it into the ZIP download. */
export async function projectFiles(
  project: EmittedProject,
  assetBlobs: Map<string, Blob>,
  options: PackageOptions = {},
) {
  const files = new Map<string, Blob>();
  for (const file of project.files) files.set(file.path, new Blob([file.content]));
  for (const [path, blob] of assetBlobs) files.set(assetUrl(path), blob);
  const load = options.loadVendorAsset ?? loadVendorAsset;
  for (const asset of project.vendorAssets) files.set(asset.path, await load(asset.sourceUrl));
  return files;
}

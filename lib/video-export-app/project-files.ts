import { assetUrl, type EmittedProject } from '@/lib/video-export';

/** Default location the app serves the vendored GSAP from (committed at public/vendor). */
const GSAP_PUBLIC_URL = '/vendor/gsap.min.js';

interface PackageOptions {
  /**
   * The vendored GSAP source text. Defaults to fetching {@link GSAP_PUBLIC_URL}
   * (served from `public/vendor/gsap.min.js`). Passing it explicitly avoids the
   * fetch (e.g. in tests).
   */
  gsapSource?: string;
  /** Load one app-local vendored binary. Injectable for deterministic unit tests. */
  loadVendorAsset?: (sourceUrl: string) => Promise<Blob>;
}

/** Fetch the app's committed, vendored GSAP so the export bundles it (no CDN at render). */
async function loadGsapSource(): Promise<string> {
  const res = await fetch(GSAP_PUBLIC_URL);
  if (!res.ok)
    throw new Error(`Failed to load vendored GSAP from ${GSAP_PUBLIC_URL} (${res.status})`);
  return res.text();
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
  files.set(project.gsapVendorPath, new Blob([options.gsapSource ?? (await loadGsapSource())]));
  return files;
}

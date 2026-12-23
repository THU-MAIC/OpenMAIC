import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const own = 'Set DATABASE_URL to your own PostgreSQL 16, or use Docker: docker compose up --build';
const reinstall = 'Run pnpm install --force and try again.';

/** The C library matters on Linux only: our builds need glibc, which Alpine does not have. */
function system() {
  const { platform, arch } = process as { platform: string; arch: string };
  if (platform !== 'linux') return { platform, arch, musl: false };
  // The report resolves the names of open connections unless told not to.
  const report = process.report as typeof process.report & { excludeNetwork: boolean };
  report.excludeNetwork = true;
  const { header } = report.getReport() as { header: { glibcVersionRuntime?: string } };
  return { platform, arch, musl: !header.glibcVersionRuntime };
}

/**
 * The bin directory of the PostgreSQL package installed for this computer. The platforms
 * we have a build for are the optional dependencies of the root package.json. Every file is
 * compared with the package's own list first, so a broken install is named as one.
 */
export function bundledBin(
  { platform, arch, musl } = system(),
  project = resolve(__dirname, '../..'),
) {
  const name = `@openmaic/pg16-${platform}-${arch}`;
  const manifest = join(project, 'package.json');
  const { optionalDependencies = {} } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const version = optionalDependencies[name];
  if (musl || !version)
    throw new Error(`No bundled database for ${platform}-${arch}${musl ? ' (musl)' : ''}. ${own}`);
  let root: string;
  try {
    root = dirname(fs.realpathSync(createRequire(manifest).resolve(name + '/package.json')));
  } catch {
    throw new Error('The bundled database is not installed. Run pnpm install and try again.');
  }
  if (!intact(root, version)) throw new Error(`The bundled database is damaged. ${reinstall}`);
  const bin = join(root, 'bin');
  try {
    for (const file of fs.readdirSync(bin)) fs.accessSync(join(bin, file), fs.constants.X_OK);
  } catch {
    throw new Error(`The bundled database has no execute permission (${bin}). ${reinstall}`);
  }
  return bin;
}

function intact(root: string, version: string) {
  try {
    if (JSON.parse(fs.readFileSync(join(root, 'package.json'), 'utf8')).version !== version)
      return false;
    const rows = fs.readFileSync(join(root, 'SHA256SUMS'), 'utf8').trim().split('\n');
    return rows.every((row) => {
      const file = join(root, row.slice(66));
      return (
        fs.lstatSync(file).isFile() &&
        createHash('sha256').update(fs.readFileSync(file)).digest('hex') === row.slice(0, 64)
      );
    });
  } catch {
    return false;
  }
}

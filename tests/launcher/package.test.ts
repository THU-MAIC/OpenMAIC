import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { bundledBin } from '@/launcher/postgres/package';
import packageJson from '@/package.json';
import { PLATFORMS, packageName } from '@/tools/postgres/targets.mjs';
import { onWindows } from './system';

let project: string;
let root: string;
const here = { platform: 'linux', arch: 'x64', musl: false };

beforeEach(() => {
  project = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'bundled ')));
  root = join(project, 'node_modules/@openmaic/pg16-linux-x64');
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ version: '16.0.1' }),
    'bin/postgres': 'program',
    'share/data': 'data',
  };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(root, name)), { recursive: true });
    fs.writeFileSync(join(root, name), text, { mode: name.startsWith('bin/') ? 0o755 : 0o644 });
  }
  const sums = Object.entries(files).map(
    ([name, text]) => `${createHash('sha256').update(text).digest('hex')}  ${name}\n`,
  );
  fs.writeFileSync(join(root, 'SHA256SUMS'), sums.join(''));
  fs.writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({ optionalDependencies: { '@openmaic/pg16-linux-x64': '16.0.1' } }),
  );
});
afterEach(() => fs.rmSync(project, { recursive: true, force: true }));

const refusal = (system = here) => {
  try {
    bundledBin(system, project);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('Accepted');
};

// The last release on npm. The next one, VERSION, adds win32-x64. The change that installs it
// uses VERSION and PLATFORMS here again.
const published = {
  version: '16.16.0',
  platforms: PLATFORMS.filter((platform) => platform !== 'win32-x64'),
};

it('locks one exact version of every published build', () => {
  expect(packageJson.optionalDependencies).toEqual(
    Object.fromEntries(
      published.platforms.map((platform) => [packageName(platform), published.version]),
    ),
  );
});

it('finds the package of this computer, in a directory with spaces', () => {
  expect(bundledBin(here, project)).toBe(join(root, 'bin'));
});

it.each([
  [{ platform: 'win32', arch: 'x64', musl: false }, 'win32-x64'],
  [{ ...here, musl: true }, 'linux-x64 (musl)'],
])('names the alternatives where there is no build (%o)', (system, name) => {
  const message = refusal(system);
  expect(message).toContain(`No bundled database for ${name}.`);
  expect(message).toContain('DATABASE_URL');
  expect(message).toContain('docker compose up');
});

it('finds a platform as soon as its package is a dependency', () => {
  const manifest = { optionalDependencies: { '@openmaic/pg16-win32-x64': '16.0.1' } };
  fs.writeFileSync(join(project, 'package.json'), JSON.stringify(manifest));
  fs.renameSync(root, join(dirname(root), 'pg16-win32-x64'));
  const system = { platform: 'win32', arch: 'x64', musl: false };
  expect(bundledBin(system, project)).toContain('pg16-win32-x64');
});

it('says in one line what is wrong with the installation', () => {
  const program = join(root, 'bin/postgres');
  fs.chmodSync(program, 0o644);
  // Windows has no such permission.
  if (!onWindows) expect(refusal()).toContain('no execute permission');
  fs.writeFileSync(program, 'cut');
  expect(refusal()).toContain('is damaged');
  fs.rmSync(program);
  expect(refusal()).toContain('is damaged');
  fs.symlinkSync(process.execPath, program);
  expect(refusal()).toContain('is damaged');
  fs.rmSync(root, { recursive: true });
  expect(refusal()).toContain('is not installed');
  expect(refusal()).not.toContain('\n');
});

/**
 * Fails when `next build` copied project files into `.next/standalone` that do
 * not belong there.
 *
 * One file system call with a path Turbopack cannot resolve is enough: it then
 * traces the whole project, or all of `data/`, local files included. The build
 * only warns, if at all. Which files it copies differs between Next.js
 * versions, so marker files planted before the build are what this looks for.
 *
 *   node scripts/check-standalone-output.mjs --plant
 *   pnpm build
 *   node scripts/check-standalone-output.mjs [directory]
 *
 * Planting never replaces a file, and the check removes what was planted.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MARKER = 'standalone-output-marker.txt';
const MARKER_TEXT = 'Planted by scripts/check-standalone-output.mjs.\n';
const MARKERS = [
  MARKER,
  `data/${MARKER}`,
  'data/instance-secret.key',
  'data/classrooms/standalone-output-marker.json',
  'data/usage/standalone-output-marker.jsonl',
  `data/materials/standalone-output-marker/${MARKER}`,
];

if (process.argv[2] === '--plant') {
  for (const marker of MARKERS) {
    mkdirSync(dirname(marker), { recursive: true });
    if (!existsSync(marker)) writeFileSync(marker, MARKER_TEXT);
  }
  process.exit(0);
}

const directory = process.argv[2] ?? '.next/standalone';

// `dist` has the Runtime builds. `pnpm build` writes one before `next build`,
// so it needs no marker.
const UNEXPECTED = new Set(['openmaic.yml', 'dist']);

// Next.js puts these there itself. Any other dotfile, and the operator's own
// configuration, can only come from tracing the project root.
const EXPECTED_DOTFILES = new Set(['.next', '.env', '.env.production']);

const entries = readdirSync(directory);
if (!entries.includes('server.js')) {
  console.error(`${directory} is not a standalone build: it has no server.js.`);
  process.exit(1);
}
if (!MARKERS.every((marker) => existsSync(marker))) {
  console.error('No marker files to look for. Run this with --plant before the build.');
  process.exit(1);
}
const unexpected = [
  ...entries.filter(
    (name) => UNEXPECTED.has(name) || (name.startsWith('.') && !EXPECTED_DOTFILES.has(name)),
  ),
  ...MARKERS.filter((marker) => existsSync(join(directory, marker))),
];
for (const marker of MARKERS) {
  if (readFileSync(marker, 'utf8') === MARKER_TEXT) rmSync(marker);
}
if (unexpected.length > 0) {
  console.error(
    [
      `${directory} contains files that do not belong in a build:`,
      ...unexpected.map((name) => `- ${name}`),
      'Look for "tracing of the whole project" in the build log and add',
      '/* turbopackIgnore: true */ as the first argument of the calls it names.',
      'When the log names none, the *.nft.json files in .next/server list what each route copied.',
    ].join('\n'),
  );
  process.exit(1);
}
console.log(`${directory} contains no project files that do not belong in a build.`);

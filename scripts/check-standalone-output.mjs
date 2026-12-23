/**
 * Fails when `next build` copied the project directory into `.next/standalone`.
 *
 * One file system call with a path Turbopack cannot resolve is enough: it then
 * traces the whole project, local files included. The build only warns.
 *
 *   node scripts/check-standalone-output.mjs [directory]
 */
import { readdirSync } from 'node:fs';

const directory = process.argv[2] ?? '.next/standalone';

// Next.js puts these there itself. Any other dotfile, and the operator's own
// configuration, can only come from tracing the project root.
const EXPECTED_DOTFILES = new Set(['.next', '.env', '.env.production']);

const entries = readdirSync(directory);
if (!entries.includes('server.js')) {
  console.error(`${directory} is not a standalone build: it has no server.js.`);
  process.exit(1);
}
const unexpected = entries.filter(
  (name) => name === 'openmaic.yml' || (name.startsWith('.') && !EXPECTED_DOTFILES.has(name)),
);
if (unexpected.length > 0) {
  console.error(
    [
      `${directory} contains files that do not belong in a build:`,
      ...unexpected.map((name) => `- ${name}`),
      'Look for "tracing of the whole project" in the build log and add',
      '/* turbopackIgnore: true */ as the first argument of the calls it names.',
    ].join('\n'),
  );
  process.exit(1);
}
console.log(`${directory} contains no project files that do not belong in a build.`);

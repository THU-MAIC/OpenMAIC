// `pnpm dev` and `pnpm start`: the Runtime with the website, and with the local database when
// none is configured.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { startDevelopment } from './start.mjs';
import { loadSettings } from './settings.mjs';

const require = createRequire(import.meta.url);
const LOOPBACK = /^(?:localhost|127\.[\d.]+|\[?::1\]?)$/i;

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} settings
 */
function addressOf(args, settings) {
  const { port, hostname } = parseArgs({
    args,
    options: {
      port: { type: 'string', short: 'p' },
      hostname: { type: 'string', short: 'H' },
    },
  }).values;
  const number = Number(port ?? (settings.PORT?.trim() || 3000));
  if (!Number.isInteger(number) || number < 1 || number > 65535) {
    throw new Error('Choose a web port between 1 and 65535.');
  }
  return { port: number, hostname };
}

/**
 * The Runtime, which serves the built website as well, in this process.
 * @param {string[]} args
 */
async function startWebsite(args) {
  const settings = loadSettings(process.cwd(), false);
  const { port, hostname } = addressOf(args, settings);
  if (!existsSync(join(process.cwd(), 'dist/web/index.html'))) {
    throw new Error('Build the website first with pnpm build, then start again.');
  }
  const host = hostname ?? (settings.OPENMAIC_RUNTIME_HOST?.trim() || '0.0.0.0');
  Object.assign(process.env, settings, {
    OPENMAIC_RUNTIME_HOST: host,
    OPENMAIC_RUNTIME_PORT: String(port),
    // On this machine only, the CLI finds the Runtime through its connection file as well.
    OPENMAIC_RUNTIME_PUBLIC:
      settings.OPENMAIC_RUNTIME_PUBLIC?.trim() || String(!LOOPBACK.test(host)),
  });
  await import('../runtime/run.mjs');
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'dev' && command !== 'start') {
    throw new Error('Use pnpm dev or pnpm start.');
  }
  // A configured database never loads the local one.
  if (!process.env.DATABASE_URL?.trim() || args.includes('--init-local')) {
    const unregister = require('tsx/cjs/api').register();
    const { launchLocal } = require('./local.ts');
    if (await launchLocal(command, args, ({ webUrl }) => console.log('Open ' + webUrl))) return;
    unregister();
  }
  if (command === 'start') return startWebsite(args);
  const settings = loadSettings(process.cwd(), true);
  await startDevelopment(settings, addressOf(args, settings));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

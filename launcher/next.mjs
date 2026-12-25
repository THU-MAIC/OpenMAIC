// `pnpm dev` and `pnpm start`: Next's own command with the Runtime, and with the local database
// when none is configured.
import { createRequire } from 'node:module';

import { startWithRuntime } from './start.mjs';

const require = createRequire(import.meta.url);
const [web, ...args] = process.argv.slice(2);
async function main() {
  // A configured database never loads the launcher.
  if (!process.env.DATABASE_URL?.trim() || args.includes('--init-local')) {
    const unregister = require('tsx/cjs/api').register();
    const { launchLocal } = require('./local.ts');
    if (await launchLocal(web, args, ({ webUrl }) => console.log('Open ' + webUrl))) return;
    unregister();
  }
  const next = require.resolve('next/dist/bin/next');
  if (await startWithRuntime(next, [web, ...args], web === 'dev')) return;
  process.argv.splice(1, 2, next, web);
  require(next);
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

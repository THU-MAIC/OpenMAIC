// `pnpm dev` and `pnpm start`: Next's own command, after the local database when none is configured.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const [web, ...args] = process.argv.slice(2);
async function main() {
  // A configured database never loads the launcher.
  if (!process.env.DATABASE_URL?.trim() || args.includes('--init-local')) {
    const unregister = require('tsx/cjs/api').register();
    const { launchLocal } = require('./local.ts');
    if (await launchLocal(web, args, ({ webUrl }) => console.log('Open ' + webUrl))) return;
    // Next runs in this process, as it would without a TypeScript loader.
    unregister();
  }
  process.argv.splice(1, 2, require.resolve('next/dist/bin/next'), web);
  require('next/dist/bin/next');
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

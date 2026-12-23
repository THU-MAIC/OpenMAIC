// Keep Next's CLI and argument handling untouched on ordinary checkouts.
import { createRequire } from 'node:module';

const args = process.argv.slice(2);
const init = args.includes('--init-local');
async function main() {
  const url = process.env.DATABASE_URL;
  const external = url && /^postgres(ql)?:/i.test(url) && URL.canParse(url);
  if (init || (process.env.OPENMAIC_PG_BIN && !external)) {
    await import('tsx');
    const { launchLocal } = createRequire(import.meta.url)('./local.ts');
    if (await launchLocal('dev', args, ({ webUrl }) => console.log('Open ' + webUrl))) return;
  }
  process.argv.splice(1, 1, createRequire(import.meta.url).resolve('next/dist/bin/next'), 'dev');
  createRequire(import.meta.url)('next/dist/bin/next');
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

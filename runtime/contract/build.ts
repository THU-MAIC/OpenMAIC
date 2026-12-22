/**
 * Writes the generated OpenAPI document and SDK (`pnpm gen:runtime-contract`),
 * or with `--check` fails when the committed files differ from what the
 * schemas generate (`pnpm check:runtime-contract`, run in CI).
 */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { format, resolveConfig } from 'prettier';

import { buildOpenApi, buildSdk } from './codegen';

const outputs = [
  {
    file: new URL('./generated/openapi.json', import.meta.url),
    build: () => JSON.stringify(buildOpenApi()),
  },
  { file: new URL('./generated/sdk.ts', import.meta.url), build: buildSdk },
];

async function formatted(file: URL, source: string): Promise<string> {
  const path = fileURLToPath(file);
  const config = (await resolveConfig(path)) ?? {};
  return format(source, { ...config, filepath: path });
}

async function main(check: boolean): Promise<number> {
  let stale = 0;
  for (const { file, build } of outputs) {
    const expected = await formatted(file, build());
    if (!check) {
      await writeFile(file, expected);
      continue;
    }
    const actual = await readFile(file, 'utf8').catch(() => '');
    if (actual !== expected) {
      stale += 1;
      console.error(`${fileURLToPath(file)} is out of date with the schemas.`);
    }
  }
  if (stale) console.error('Run `pnpm gen:runtime-contract` and commit the result.');
  return stale ? 1 : 0;
}

main(process.argv.includes('--check')).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);

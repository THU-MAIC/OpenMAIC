#!/usr/bin/env node
/**
 * Bundle the process that parses uploaded PDF and PPTX files
 * (lib/document/local-parser/process.ts) into lib/document/local-parser/dist/,
 * from where the server starts it. A gitignored build artifact, produced on
 * install and by `dev` and `build`; run `pnpm build:local-parser` after
 * editing the parser of a running server.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outfile = path.join(root, 'lib/document/local-parser/dist/process.mjs');

/**
 * jsdom, which the equation converter builds its MathML with, looks up the file
 * of a helper for synchronous requests as it loads. Nothing here makes a
 * request, and the file is not part of the bundle.
 */
const withoutSyncRequests = {
  name: 'jsdom-without-sync-requests',
  setup(builder) {
    builder.onLoad({ filter: /[/\\]jsdom[/\\]living[/\\]xmlhttprequest\.js$/ }, async (args) => {
      const lookup = 'require.resolve ? require.resolve("./xhr-sync-worker.js") : null';
      const source = await readFile(args.path, 'utf8');
      if (!source.includes(lookup))
        throw new Error(`${args.path} no longer has the expected lookup`);
      return { contents: source.replace(lookup, 'null'), loader: 'js' };
    });
  },
};

export async function buildLocalParser() {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['lib/document/local-parser/process.ts'],
    outfile,
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    // Keep native bindings out of the bundle. Let unpdf and the importer's
    // PDF.js load their optional canvas backends at runtime.
    external: ['sharp', '@napi-rs/canvas', 'canvas'],
    // CommonJS dependencies inside the bundle call `require` for Node's modules.
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
    },
    plugins: [withoutSyncRequests],
    logLevel: 'warning',
  });
  await mkdir(path.dirname(outfile), { recursive: true });
  // Replaced in one step: another process may be starting the current one.
  const temporary = `${outfile}.${randomUUID()}.tmp`;
  await writeFile(temporary, result.outputFiles[0].contents);
  await rename(temporary, outfile);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildLocalParser();

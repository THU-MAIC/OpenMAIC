import { build } from 'esbuild';
import { expect, it } from 'vitest';

/** Not these: they are loaded inside functions that only the Runtime calls. */
const LAZY = /^(?:dynamic-import|require-call)$/;

it('imports no Node.js module in the web app, unused exports included', async () => {
  // `vite build` drops what is not used. The development server does not: one
  // such import there leaves every page blank.
  const { metafile } = await build({
    entryPoints: ['web/main.tsx'],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    outdir: 'out',
    write: false,
    metafile: true,
    treeShaking: false,
    ignoreAnnotations: true,
    logLevel: 'silent',
    // Packages of others are left out; ours are bundled from their builds.
    plugins: [
      {
        name: 'own-modules',
        setup({ onResolve }) {
          onResolve({ filter: /^[\w@]/ }, ({ path, kind }) =>
            kind === 'entry-point' || /^@(?:openmaic)?\//.test(path)
              ? undefined
              : { path, external: true },
          );
        },
      },
    ],
    loader: { '.css': 'empty' },
  });
  const imports = Object.entries(metafile.inputs).flatMap(([file, input]) =>
    input.imports
      .filter(({ path, kind }) => path.startsWith('node:') && !LAZY.test(kind))
      .map(({ path }) => `${file} -> ${path}`),
  );
  expect(imports).toEqual([]);
}, 60_000);

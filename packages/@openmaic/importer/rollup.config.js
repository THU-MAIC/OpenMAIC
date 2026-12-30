import { readFileSync } from 'node:fs';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import typescript from '@rollup/plugin-typescript';
import terser from '@rollup/plugin-terser';
import json from '@rollup/plugin-json';
import globals from 'rollup-plugin-node-globals';
import builtins from 'rollup-plugin-node-builtins';

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
// Keep workspace modules bundled because the DSL has no CommonJS export.
const externalPackages = Object.entries({ ...manifest.dependencies, ...manifest.peerDependencies })
  .filter(([, range]) => !range.startsWith('workspace:'))
  .map(([name]) => name);

const onwarn = (warning) => {
  if (warning.code === 'CIRCULAR_DEPENDENCY') return;
  console.warn(`(!) ${warning.message}`);
};

const plugins = [
  nodeResolve({ browser: true, preferBuiltins: false }),
  commonjs(),
  json(),
  typescript({ tsconfig: './tsconfig.json' }),
  terser(),
  globals({
    dirname: false,
    filename: false,
    // @openmaic/dsl ships browser-safe ES2022 and never needs Node global
    // shims. This plugin re-parses any module mentioning `global`/`process`
    // with an old acorn that predates `??`, so keep it off the dsl build.
    exclude: [/[\\/]@openmaic[\\/]dsl[\\/]dist[\\/]/],
  }),
  builtins(),
];

const createEntryConfig = (input, output, entryPlugins = plugins) => ({
  input,
  onwarn,
  external: (id) =>
    output.format !== 'umd' &&
    externalPackages.some((name) => id === name || id.startsWith(name + '/')),
  output: { ...output, inlineDynamicImports: true },
  plugins: entryPlugins,
});

const shapesPlugins = [
  nodeResolve({ browser: true, preferBuiltins: false }),
  commonjs(),
  typescript({ tsconfig: './tsconfig.json' }),
  terser(),
];

const builds = [
  // The local HTML demo needs a standalone script during development only.
  ...(process.env.ROLLUP_WATCH
    ? [
        createEntryConfig('src/index.ts', {
          file: 'dist/index.umd.js',
          format: 'umd',
          name: 'pptxtojsonPro',
        }),
      ]
    : []),
  createEntryConfig('src/index.ts', { file: 'dist/index.cjs', format: 'cjs' }),
  createEntryConfig('src/index.ts', { file: 'dist/index.js', format: 'es' }),
  createEntryConfig(
    'src/shapesEntry.ts',
    { file: 'dist/shapes.cjs', format: 'cjs' },
    shapesPlugins,
  ),
  createEntryConfig('src/shapesEntry.ts', { file: 'dist/shapes.js', format: 'es' }, shapesPlugins),
];

export default builds;

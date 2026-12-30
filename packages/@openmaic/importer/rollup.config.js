import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import typescript from '@rollup/plugin-typescript';
import terser from '@rollup/plugin-terser';
import json from '@rollup/plugin-json';
import globals from 'rollup-plugin-node-globals';
import builtins from 'rollup-plugin-node-builtins';

const onwarn = (warning) => {
  if (warning.code === 'CIRCULAR_DEPENDENCY') return;
  console.warn(`(!) ${warning.message}`);
};

const plugins = [
  nodeResolve({ browser: true, preferBuiltins: false }),
  commonjs(),
  json(),
  typescript({ tsconfig: './tsconfig.json' }),
  {
    name: 'pdfjs-worker-runtime-import',
    renderDynamicImport({ moduleId, targetModuleId }) {
      // PDF.js can load its already configured worker URL as a module when
      // a real Worker cannot start. Leave that URL to the runtime in a
      // second bundling pass such as Next.js, just as PDF.js does upstream.
      if (
        targetModuleId === null &&
        /[/\\]pdfjs-dist[/\\]legacy[/\\]build[/\\]pdf\.mjs$/.test(moduleId)
      ) {
        return {
          left: 'import(/* webpackIgnore: true */ /* turbopackIgnore: true */ ',
          right: ')',
        };
      }
      return null;
    },
  },
  terser({ format: { comments: /webpackIgnore|turbopackIgnore/ } }),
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
  createEntryConfig('src/index.ts', {
    file: 'dist/index.umd.js',
    format: 'umd',
    name: 'pptxtojsonPro',
  }),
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

import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const local = (path) => fileURLToPath(new URL(path, import.meta.url));
await rm(local('dist'), { recursive: true, force: true });
await mkdir(local('dist/vendor'), { recursive: true });

// Ship the workspace builds, whose fixes for editable OMML, shape geometry and
// XML escaping are not present in the unmodified npm versions.
await Promise.all([
  copyFile(local('../../pptxgenjs/dist/pptxgen.es.js'), local('dist/vendor/pptxgenjs.mjs')),
  copyFile(local('../../pptxgenjs/LICENSE'), local('dist/vendor/pptxgenjs-LICENSE')),
  readFile(local('../../mathml2omml/dist/index.js'), 'utf8').then((code) =>
    writeFile(
      local('dist/vendor/mathml2omml.mjs'),
      code.replace(/^\/\/# sourceMappingURL=.*$/m, ''),
    ),
  ),
  cp(local('../../mathml2omml/src'), local('dist/vendor/mathml2omml-source'), {
    recursive: true,
  }).then(() =>
    copyFile(local('../../mathml2omml/LICENSE'), local('dist/vendor/mathml2omml-source/LICENSE')),
  ),
  build({
    entryPoints: [local('../geometry/dist/index.js')],
    outfile: local('dist/vendor/geometry.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    external: ['@openmaic/dsl', 'entities', 'svg-pathdata', 'tinycolor2'],
    legalComments: 'linked',
  }),
]);

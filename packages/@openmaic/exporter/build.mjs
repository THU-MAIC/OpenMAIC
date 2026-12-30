import { copyFile, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const local = (path) => fileURLToPath(new URL(path, import.meta.url));
await rm(local('dist'), { recursive: true, force: true });
await mkdir(local('dist/vendor'), { recursive: true });

// Ship the workspace build, whose fixes for editable OMML, shape geometry and
// XML escaping are not present in the unmodified npm version.
await Promise.all([
  copyFile(local('src/vendor/tex2omml-mathml.js'), local('dist/vendor/tex2omml-mathml.js')),
  copyFile(local('../../pptxgenjs/dist/pptxgen.es.js'), local('dist/vendor/pptxgenjs.mjs')),
  copyFile(local('../../pptxgenjs/LICENSE'), local('dist/vendor/pptxgenjs-LICENSE')),
]);

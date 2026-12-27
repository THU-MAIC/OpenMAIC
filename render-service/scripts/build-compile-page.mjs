import { createRequire } from 'node:module';
const { build } = createRequire(new URL('../../package.json', import.meta.url))('esbuild');
import { fileURLToPath } from 'node:url';
import { cp, mkdir } from 'node:fs/promises';
const root = fileURLToPath(new URL('../../', import.meta.url));
const out = root + 'render-service/dist/compile';
await mkdir(out, { recursive: true });
const result = await build({
  absWorkingDir: root,
  entryPoints: ['lib/video-export-app/compile-page.ts'],
  outfile: out + '/bundle.js',
  bundle: true,
  minify: true,
  metafile: true,
  platform: 'browser',
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: { '.woff2': 'file', '.woff': 'file' },
  assetNames: 'fonts/[name]-[hash]',
  publicPath: '/',
});
for (const path of Object.keys(result.metafile.inputs)) {
  if (
    /(?:^|\/)(?:dexie|lib\/store|lib\/device-storage|lib\/export\/proxied-fetch)(?:[./]|$)/i.test(
      path,
    )
  )
    throw new Error('Browser storage or network dependency: ' + path);
}
for (const path of ['gsap.min.js', 'video-export/fonts']) {
  await cp(root + 'public/vendor/' + path, out + '/vendor/' + path, { recursive: true });
}

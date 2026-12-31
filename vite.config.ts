/**
 * The web app's build, into `dist/web/` for the Runtime to serve, and its
 * development server, which passes everything the Runtime answers on to it.
 * `launcher/app.mjs` starts both.
 */
import path from 'node:path';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin, type ProxyOptions } from 'vite';

import { extendViteConfig } from './host/vite';
import { loadSettings } from './launcher/settings.mjs';
import { buildFrameSecurityHeaders } from './lib/server/frame-security';
import { pageHead } from './lib/server/page-head';
import { staticFileHeaders } from './lib/server/static-headers';

const root = import.meta.dirname;

// NEXT_PUBLIC_PI_CHAT_ENABLED used to opt out of Pi into the legacy
// director-graph classroom chat. That runtime is gone, so a production build
// that still carries any value which once selected it fails instead of
// silently switching the deployment to Pi. These values never did.
const PI_CHAT_FLAG_VALUES_STILL_ACCEPTED = new Set(['', 'true', '1']);

function refuseRemovedPiChatFlag(piChatFlag: string | undefined): void {
  if (piChatFlag === undefined || PI_CHAT_FLAG_VALUES_STILL_ACCEPTED.has(piChatFlag)) return;
  throw new Error(
    `NEXT_PUBLIC_PI_CHAT_ENABLED is set to ${JSON.stringify(piChatFlag)}, but the legacy ` +
      'director-graph classroom chat has been removed and this variable can no longer ' +
      'select it. Remove NEXT_PUBLIC_PI_CHAT_ENABLED, then select a model that supports ' +
      'tool calling for Classroom (Settings → Course Model Config, or the `classroom` ' +
      'slot in openmaic.yml and the `llm` slot it inherits from). For Gemini, use the ' +
      'native `google` preset. If the model configuration is managed by an administrator, ' +
      'ask them to make this change.',
  );
}

/** The settings the pages are built with. The Runtime reads the same ones back (`runtime/web-app.ts`). */
function publicSettings(settings: NodeJS.ProcessEnv): Record<string, string> {
  const values = Object.entries(settings).filter(
    (entry): entry is [string, string] => entry[0].startsWith('NEXT_PUBLIC_') && !!entry[1],
  );
  return {
    ...Object.fromEntries(values),
    INTERACTIVE_ASSET_BASE_URL:
      settings.INTERACTIVE_ASSET_BASE_URL?.trim() || '/vendor/interactive',
  };
}

function openmaic(values: Record<string, string>, frameAncestors: string | undefined): Plugin[] {
  return [
    {
      name: 'openmaic:settings',
      apply: 'build',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'public-env.json',
          source: JSON.stringify(values, null, 2),
        });
      },
    },
    {
      // The Runtime does both where it serves the build.
      name: 'openmaic:development',
      apply: 'serve',
      transformIndexHtml: (html) => html.replace('<!--OPENMAIC_HEAD-->', pageHead()),
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          for (const { key, value } of buildFrameSecurityHeaders(frameAncestors)) {
            response.setHeader(key, value);
          }
          const { pathname } = new URL(request.url ?? '/', 'http://localhost');
          response.setHeaders(new Map(Object.entries(staticFileHeaders(pathname))));
          next();
        });
      },
    },
  ];
}

export default defineConfig(({ command }) => {
  const settings = loadSettings(root, command === 'serve');
  if (command === 'build') refuseRemovedPiChatFlag(settings.NEXT_PUBLIC_PI_CHAT_ENABLED);
  const values = publicSettings(settings);

  // The Runtime checks a write's origin against the address the browser used.
  const runtime: ProxyOptions = {
    target: settings.OPENMAIC_DEV_RUNTIME_URL?.trim() || 'http://127.0.0.1:3001',
    changeOrigin: false,
  };

  return extendViteConfig({
    root,
    plugins: [react(), tailwindcss(), openmaic(values, settings.ALLOWED_FRAME_ANCESTORS)],
    resolve: { alias: { '@': root } },
    envPrefix: ['VITE_', 'NEXT_PUBLIC_'],
    define: {
      // Before the names in it: the development server assigns these in order.
      'process.env': {},
      ...Object.fromEntries(
        Object.entries(values).map(([name, value]) => [
          `process.env.${name}`,
          JSON.stringify(value),
        ]),
      ),
    },
    // Else the scan follows every HTML file of the repository.
    optimizeDeps: { entries: ['index.html'] },
    build: {
      outDir: path.join(root, 'dist/web'),
      emptyOutDir: true,
      // Imported in functions only the Runtime calls, of modules both use.
      rolldownOptions: { external: ['undici'] },
    },
    server: {
      port: 3000,
      strictPort: true,
      // Testing on a phone over the LAN, or behind a tunnel. An IP address and
      // the local names are always allowed.
      allowedHosts: (settings.OPENMAIC_DEV_ORIGINS ?? '')
        .split(',')
        .map((origin) => origin.trim().replace(/^\*\./, '.'))
        .filter(Boolean),
      proxy: { '/api': runtime, '/auth/callback': runtime, '/oauth': runtime },
    },
  });
});

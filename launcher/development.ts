/**
 * What Vite's development server does as the site's front (`vite.config.ts`):
 * it gets its pages from the Runtime, and serves none of the checkout's private
 * files. It is not behind the site's access code, and a phone on the network
 * may reach it.
 */
import { realpathSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';

import { normalizePath, type Connect, type Plugin, type ViteDevServer } from 'vite';

import { buildFrameSecurityHeaders } from '../lib/server/frame-security';
import { staticFileHeaders } from '../lib/server/static-headers';

/** A list of our own takes the place of Vite's, so this has all of its entries first. */
const PRIVATE_NAMES = [
  ...['.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**'],
  // With copies such as `openmaic.yml.bak`.
  ...['.env*', 'openmaic.yml*', 'server-providers*.yml*'],
];

/** The settings that put private files elsewhere. */
const PRIVATE_PATHS = [
  'OPENMAIC_CONFIG',
  'OPENMAIC_CLASSROOMS_DIR',
  'OPENMAIC_RUNTIME_CONNECTION_FILE',
];

/** What `server.fs.deny` has: names anywhere, and these files and directories of the deployment. */
export function privateFiles(root: string, settings: NodeJS.ProcessEnv): string[] {
  const configured = PRIVATE_PATHS.flatMap((name) => settings[name]?.trim() || []);
  const paths = ['data', 'logs', ...configured].flatMap((name) => {
    const file = path.resolve(root, name);
    try {
      return [file, realpathSync(file)];
    } catch {
      return [file];
    }
  });
  return [
    ...PRIVATE_NAMES,
    ...new Set(
      paths.flatMap((file) => {
        // A directory of the checkout's path may have a name that reads as a pattern.
        const pattern = normalizePath(file).replace(/[\\()[\]{}!*?+@|]/g, '\\$&');
        return [pattern, `${pattern}/**`];
      }),
    ),
  ];
}

/** Joined, not resolved, as the Runtime reads it: `//name/` names no host. */
const pathnameOf = (url: string) => new URL(`http://localhost${url}`).pathname;

/** The application's own page, not one a host answers with. */
const isApplicationPage = (html: string) => html.includes('src="/web/main.tsx"');

/** Everything Vite has no file for: a page, a host's own route, or a missing file. */
function answerFromRuntime(server: ViteDevServer, runtime: string): Connect.NextHandleFunction {
  const answer = async (req: IncomingMessage, res: ServerResponse, url: string) => {
    const pathname = pathnameOf(url);
    // For programs on this computer, which have the Runtime's own address.
    if (pathname.startsWith('/v1/')) return void res.writeHead(404).end();
    const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
      const forwarded = httpRequest(new URL(runtime), {
        method: req.method,
        path: url,
        // The `Host` too: a host goes by it, and so does the check of a write's origin.
        headers: { ...req.headers, 'accept-encoding': 'identity' },
      });
      forwarded.on('response', resolve).on('error', reject);
      res.once('close', () => forwarded.destroy());
      req.pipe(forwarded);
    });
    // They are for a file of ours, which this answer is not.
    for (const name of Object.keys(staticFileHeaders(pathname))) res.removeHeader(name);
    res.statusCode = upstream.statusCode!;
    for (const [name, value] of Object.entries(upstream.headers)) {
      if (!['connection', 'keep-alive', 'transfer-encoding'].includes(name)) {
        res.setHeader(name, value!);
      }
    }
    const isHtml = upstream.headers['content-type']?.startsWith('text/html');
    if (!isHtml || upstream.headers['content-encoding'] || req.method === 'HEAD') {
      return pipeline(upstream, res);
    }
    const html = await text(upstream);
    if (!isApplicationPage(html)) return void res.end(html);
    const page = await server.transformIndexHtml(url, html);
    res.removeHeader('content-length');
    res.removeHeader('etag');
    res.end(page);
  };
  return (req, res, next) => {
    answer(req, res, req.originalUrl ?? req.url!).catch((error: NodeJS.ErrnoException) => {
      if (res.destroyed) return;
      if (res.headersSent) return void res.destroy();
      if (error.code !== 'ECONNREFUSED') return next(error);
      res.statusCode = 502;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end('The Runtime does not answer. Start both with `pnpm dev`, then reload.');
    });
  };
}

export function developmentServer({
  root,
  runtime,
  settings,
}: {
  root: string;
  /** The Runtime's address. */
  runtime: string;
  settings: NodeJS.ProcessEnv;
}): Plugin {
  return {
    name: 'openmaic:development',
    apply: 'serve',
    // Added to what a host sets in `extendViteConfig`, which cannot drop it by accident.
    config: () => ({
      // Vite itself then answers no page, whose request the host's checks have not seen.
      appType: 'custom',
      server: { fs: { deny: privateFiles(root, settings) } },
    }),
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        for (const { key, value } of buildFrameSecurityHeaders(settings.ALLOWED_FRAME_ANCESTORS)) {
          response.setHeader(key, value);
        }
        const headers = staticFileHeaders(pathnameOf(request.url ?? '/'));
        response.setHeaders(new Map(Object.entries(headers)));
        next();
      });
      return () => void server.middlewares.use(answerFromRuntime(server, runtime));
    },
  };
}

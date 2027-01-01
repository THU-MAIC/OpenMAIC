/** The built web app: its files, and `index.html` for every page address. */
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline, Readable } from 'node:stream';
import { createGzip } from 'node:zlib';

import type { RuntimeWebExtensions } from '@/runtime/extensions';
import { getUrl } from '@/lib/server/http';
import { parseRangeHeader } from '@/lib/server/http-range';
import { staticFileHeaders } from '@/lib/server/static-headers';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.otf': 'font/otf',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webmanifest': 'application/manifest+json',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/** Worth compressing; the other types are compressed already. */
const COMPRESSIBLE = /\.(?:css|html|js|json|map|mjs|otf|svg|ttf|txt|wasm|webmanifest)$/i;
const MIN_COMPRESSED_BYTES = 1024;

const acceptsGzip = (headers: Headers) =>
  /(?:^|,)\s*(?:gzip|\*)\s*(?:;\s*q=(?!0(?:\.0+)?\s*(?:,|$))[\d.]+\s*)?(?:,|$)/i.test(
    headers.get('accept-encoding') ?? '',
  );

/** A build names these by their content: `/assets/index-B4x9_kQz.js`. */
const HASHED = /^\/assets\/.+-[\w-]{8,}\.\w+$/;

/** JSON that stays data inside a `<script>` element, whatever its strings contain. */
export function scriptJson(value: unknown): string {
  return (JSON.stringify(value) ?? 'null').replace(
    /[<>&\u2028\u2029]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** The file of `root` a path names, or undefined when it names none that is served. */
function fileOf(root: string, pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  // `\` and `:` lead out of the directory, or to another stream of a file, on Windows.
  if (/[\\:\0]/.test(decoded)) return undefined;
  if (decoded.split('/').some((segment) => segment.startsWith('.'))) return undefined;
  const file = path.join(root, decoded);
  return file.startsWith(root + path.sep) ? file : undefined;
}

async function answerFile(request: Request, pathname: string, file: string) {
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
  const headers = new Headers({
    'content-type': CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': HASHED.test(pathname) ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'bytes',
    etag,
    ...staticFileHeaders(pathname),
  });
  const compressible = COMPRESSIBLE.test(file) && info.size >= MIN_COMPRESSED_BYTES;
  if (compressible) headers.set('vary', 'accept-encoding');
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers });
  }
  // The tag is a weak one, which `If-Range` never matches.
  const wanted = request.headers.has('if-range') ? null : request.headers.get('range');
  const range = parseRangeHeader(wanted, info.size);
  if (range.kind === 'unsatisfiable') {
    headers.set('content-range', `bytes */${info.size}`);
    return new Response(null, { status: 416, headers });
  }
  if (compressible && range.kind !== 'range' && acceptsGzip(request.headers)) {
    headers.set('content-encoding', 'gzip');
    headers.delete('accept-ranges');
    if (request.method === 'HEAD') return new Response(null, { headers });
    // Whichever ends first ends the other; the response reports the error.
    const compressed = pipeline(createReadStream(file), createGzip(), () => {});
    return new Response(Readable.toWeb(compressed) as ReadableStream<Uint8Array>, { headers });
  }
  const part = range.kind === 'range' ? { start: range.start, end: range.end } : undefined;
  if (part) headers.set('content-range', `bytes ${part.start}-${part.end}/${info.size}`);
  headers.set('content-length', String(part ? part.end - part.start + 1 : info.size));
  const body =
    request.method === 'HEAD' || info.size === 0
      ? null
      : (Readable.toWeb(createReadStream(file, part)) as ReadableStream<Uint8Array>);
  return new Response(body, { status: part ? 206 : 200, headers });
}

const notFound = () => new Response('Not found', { status: 404 });

export function createStaticSite({
  staticDir,
  pageTemplate,
  renderBootstrap,
  renderHtmlHead,
}: RuntimeWebExtensions): (request: Request) => Promise<Response> {
  const root = staticDir && path.resolve(staticDir);
  const indexFile = root ? path.join(root, 'index.html') : pageTemplate;
  if (!indexFile) return async () => notFound();

  const page = async (request: Request): Promise<Response> => {
    const template = await readFile(indexFile, 'utf8').catch(() => undefined);
    if (template === undefined) return notFound();
    const [head, bootstrap] = await Promise.all([
      renderHtmlHead?.(request),
      renderBootstrap?.(request),
    ]);
    const parts: Record<string, string> = {
      HEAD: head ?? '',
      BOOTSTRAP: renderBootstrap
        ? `<script>window.__OPENMAIC_BOOTSTRAP__ = ${scriptJson(bootstrap)};</script>`
        : '',
    };
    // In one pass, so that nothing put in is itself replaced.
    const html = template.replace(
      /<!--OPENMAIC_(HEAD|BOOTSTRAP)-->/g,
      (_, name: string) => parts[name]!,
    );
    return new Response(html, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        // Made for this one visitor.
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  };

  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return notFound();
    const { pathname } = getUrl(request);
    if (pathname === '/' || pathname === '/index.html') return page(request);
    const file = root && fileOf(root, pathname);
    const answer = file && (await answerFile(request, pathname, file));
    if (answer) return answer;
    // A missing script or image is missing; an address with a dot can still be a page.
    const isPage =
      !path.posix.extname(pathname) || request.headers.get('accept')?.includes('text/html');
    return isPage ? page(request) : notFound();
  };
}

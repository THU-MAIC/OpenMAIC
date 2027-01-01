/** Vite's development server over real connections, in front of a Runtime with a host's own code. */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { createServer, isFileLoadingAllowed, resolveConfig, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { developmentServer, privateFiles, privateRequest } from '@/launcher/development';
import { pageHead } from '@/lib/server/page-head';
import type { RuntimeRequestGate, RuntimeWebExtensions } from '@/runtime/extensions';
import viteConfig from '@/vite.config';
import { startPublicGateway } from '../helpers/browser';

const SECRET = 'a-private-value';
const PRIVATE = [
  'openmaic.yml',
  'openmaic.yml.bak',
  '.env',
  '.env.local',
  '.envrc',
  'server.pem',
  'server-providers.yml',
  'data/runtime/connection.json',
  'data/secret.js',
  'logs/runtime.txt',
  'elsewhere/models.yml',
  'elsewhere/classrooms/one.json',
  'elsewhere/connection.json',
];

let root: string;
let vite: ViteDevServer;
let origin: string;
let gateway: Awaited<ReturnType<typeof startPublicGateway>>;
let gate: RuntimeRequestGate;
const seen = vi.fn<(request: Request) => void>();

/** As it is written: `fetch` would tidy the path. */
async function get(target: string, headers: Record<string, string> = {}, method = 'GET') {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
    (resolve, reject) => {
      const { hostname, port } = new URL(origin);
      http
        .request({ hostname, port, path: target, method, headers, agent: false }, (answer) => {
          let body = '';
          answer.setEncoding('utf8').on('data', (chunk) => (body += chunk));
          answer.on('end', () =>
            resolve({ status: answer.statusCode!, headers: answer.headers, body }),
          );
        })
        .on('error', reject)
        .end();
    },
  );
}

beforeAll(async () => {
  // Names that read as a pattern, as a checkout's directory may have.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-development-'));
  root = path.join(fs.realpathSync(base), 'my [site] (1)');
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  };
  for (const name of PRIVATE) write(name, `export default '${SECRET}';`);
  write('web/main.tsx', 'export const started: boolean = true;');
  write('lib/data/shown.ts', 'export const shown: boolean = true;');
  write('openmaic.example.yml', 'version: 1');
  write('public/logos/one.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  fs.copyFileSync('index.html', path.join(root, 'index.html'));

  const extensions: RuntimeWebExtensions = {
    requestGate: (request) => {
      seen(request);
      return gate(request);
    },
    renderHtmlHead: async ({ headers }) =>
      pageHead(`<title>School of ${headers.get('host')}</title>`),
    renderBootstrap: () => ({ homeMode: 'lobby' }),
    pageTemplate: path.join(root, 'index.html'),
    httpRoutes: [
      { method: 'GET', pattern: '/robots.txt', handler: async () => new Response('of the host') },
    ],
  };
  gateway = await startPublicGateway(extensions);
  const settings = {
    OPENMAIC_CONFIG: 'elsewhere/models.yml',
    OPENMAIC_CLASSROOMS_DIR: path.join(root, 'elsewhere/classrooms'),
    OPENMAIC_RUNTIME_CONNECTION_FILE: 'elsewhere/connection.json',
  } as unknown as NodeJS.ProcessEnv;
  vite = await createServer({
    configFile: false,
    root,
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true },
    plugins: [developmentServer({ root, runtime: `http://127.0.0.1:${gateway.port}`, settings })],
    server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
  });
  await vite.listen();
  origin = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}`;
}, 60_000);

beforeEach(() => {
  seen.mockClear();
  gate = () => undefined;
});

afterAll(async () => {
  await vite?.close();
  await gateway?.close();
  if (root) fs.rmSync(path.dirname(root), { recursive: true, force: true, maxRetries: 5 });
});

describe('the private files of a checkout', () => {
  it.each(PRIVATE)('%s is not served, however it is asked for', async (name) => {
    const encoded = encodeURI(name);
    const absolute = encodeURI(path.join(root, name).replaceAll('\\', '/').replace(/^\//, ''));
    const targets = [`/${encoded}`, `/@fs/${absolute}`].flatMap((target) =>
      ['', '?raw', '?import&raw', '?url', '?import&url', '?inline', '?import', '?t=1'].map(
        (query) => target + query,
      ),
    );
    targets.push(
      `/${encoded.toUpperCase()}?raw`,
      `/./web/../${encoded}?raw`,
      `/web/%2e%2e/${encoded}`,
      `/${encoded.replaceAll('.', '%2e')}`,
      `/${encoded}%20`,
      `/${encoded}.`,
      `/${encoded}::$DATA`,
      `/${encoded}/?raw`,
      `/${encoded.replaceAll('/', '%5c')}?raw`,
    );
    for (const target of targets) {
      expect((await get(target, { accept: '*/*' })).body, target).not.toContain(SECRET);
    }
  });

  it('checks Windows drive paths and configured files outside the root before transforms', () => {
    const denied = privateRequest('C:\\Work [site]', [
      'c:/work [site]/elsewhere/connection.json',
      'D:\\Private Files\\db',
    ]);
    expect(denied('/ELSEWHERE%5cCONNECTION.JSON?import')).toBe(true);
    expect(denied('/@fs/c:/Work%20[site]/elsewhere/connection.json?raw')).toBe(true);
    expect(denied('/@fs/d:/private%20files/db/models.json?url')).toBe(true);
    expect(denied('/@fs/D:/private%20files/db-public/models.json')).toBe(false);
  });

  it('leaves the sources', async () => {
    expect((await get('/web/main.tsx')).body).toContain('started');
    expect((await get('/lib/data/shown.ts')).body).toContain('shown');
    expect((await get('/openmaic.example.yml')).body).toBe('version: 1');
  });

  it('are refused by the application’s own configuration, which keeps what Vite refuses', async () => {
    const config = await viteConfig({ command: 'serve', mode: 'development' });
    const resolved = (await resolveConfig({ ...config, configFile: false }, 'serve')) as Parameters<
      typeof isFileLoadingAllowed
    >[0];
    const allowed = (name: string) =>
      isFileLoadingAllowed(resolved, path.resolve(name).replaceAll('\\', '/'));
    expect(allowed('web/main.tsx')).toBe(true);
    for (const name of ['openmaic.yml', 'data/runtime/connection.json', '.env.local']) {
      expect(allowed(name), name).toBe(false);
    }
    const defaults = await resolveConfig({ configFile: false }, 'serve');
    expect(privateFiles(process.cwd(), {} as NodeJS.ProcessEnv)).toEqual(
      expect.arrayContaining(defaults.server.fs.deny),
    );
  });
});

describe('a page in development', () => {
  const page = { accept: 'text/html', 'sec-fetch-dest': 'document' };

  it.each(['/', '/workspace', '/classroom/one?scene=2', '/index.html'])(
    'at %s has the host’s head, its values and Vite’s scripts',
    async (address) => {
      const answer = await get(address, { ...page, host: 'localhost:3000' });
      expect(answer.status).toBe(200);
      expect(answer.body).toContain('<title>School of localhost:3000</title>');
      expect(answer.body).not.toContain('<title>OpenMAIC</title>');
      expect(answer.body).toContain('window.__OPENMAIC_BOOTSTRAP__ = {"homeMode":"lobby"}');
      expect(answer.body).toContain('/@vite/client');
      expect(answer.body).not.toContain('<!--OPENMAIC');
      expect(answer.headers['content-security-policy']).toContain('frame-ancestors');
      expect(seen).toHaveBeenCalledOnce();
      expect(seen.mock.calls[0]![0].url).toBe(`http://localhost:3000${address}`);
    },
  );

  it('is refused or sent elsewhere by the host’s gate, whatever the request accepts', async () => {
    gate = () => new Response('<h1>Members only</h1>', { status: 403, headers: { 'x-why': 'no' } });
    for (const accept of ['text/html', '*/*']) {
      const answer = await get('/workspace', { accept });
      expect(answer).toMatchObject({ status: 403, body: '<h1>Members only</h1>' });
      expect(answer.headers['x-why']).toBe('no');
    }
    gate = () => new Response(null, { status: 302, headers: { location: '/sign-in' } });
    const answer = await get('/', page);
    expect(answer).toMatchObject({ status: 302, body: '' });
    expect(answer.headers.location).toBe('/sign-in');
  });

  it('has the headers and cookies the host’s gate adds', async () => {
    gate = () => ({
      responseHeaders: new Headers({ 'x-host': 'yes' }),
      setCookies: ['a=1; Path=/', 'b=2; Path=/'],
    });
    const answer = await get('/', page);
    expect(answer.headers['x-host']).toBe('yes');
    expect(answer.headers['set-cookie']).toEqual(
      expect.arrayContaining(['a=1; Path=/', 'b=2; Path=/']),
    );
    expect(answer.body).toContain('/@vite/client');
  });

  it('leaves routes of the host’s own and missing files to the Runtime', async () => {
    expect(await get('/robots.txt')).toMatchObject({ status: 200, body: 'of the host' });
    const missing = await get('/logos/none.svg', { accept: 'image/*' });
    expect(missing.status).toBe(404);
    expect(missing.headers['cache-control']).toBeUndefined();
    expect((await get('/logos/one.svg')).headers['cache-control']).toContain('max-age=86400');
  });

  it('does not open the contract of this computer’s programs to the network', async () => {
    for (const target of ['/v1/capabilities', '/web/../v1/capabilities']) {
      expect((await get(target)).status).toBe(404);
    }
    expect(seen).not.toHaveBeenCalled();
  });
});

/** What the pages are started with, and what a host makes of it in `host/server.ts`. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HostServer } from '@/lib/host/types';

const host = vi.hoisted(() => ({
  renderBootstrap: undefined as HostServer['renderBootstrap'],
  renderHtmlHead: undefined as HostServer['renderHtmlHead'],
}));
vi.mock('@/host/server', () => ({
  registerHost: () => {},
  get renderBootstrap() {
    return host.renderBootstrap;
  },
  get renderHtmlHead() {
    return host.renderHtmlHead;
  },
}));
const sandboxes = vi.hoisted(() => ({ enabled: vi.fn<() => Promise<boolean>>() }));
vi.mock('@/lib/server/sandbox/settings', () => ({ sandboxWorkspaceEnabled: sandboxes.enabled }));

import { renderBootstrap, renderHtmlHead, webApp } from '@/runtime/web-app';

const request = (headers: Record<string, string> = {}) =>
  new Request('http://localhost/', { headers });

beforeEach(() => {
  sandboxes.enabled.mockReset().mockResolvedValue(false);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  host.renderBootstrap = undefined;
  host.renderHtmlHead = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the bootstrap', () => {
  it('has the language and the layout of the request, and nothing private', async () => {
    vi.stubEnv('ACCESS_CODE', 'a-private-access-code');
    vi.stubEnv('DATABASE_URL', 'postgres://private/openmaic');
    const values = await renderBootstrap(
      request({
        'accept-language': 'zh-CN,zh;q=0.9',
        'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148',
      }),
    );
    expect(values).toMatchObject({ locale: 'zh-CN', initialMobileLayout: true });
    expect(Object.keys(values).sort()).toEqual([
      'homeMode',
      'initialMobileLayout',
      'locale',
      'maxDocumentBytes',
      'nativeChatEnabled',
      'sandboxWorkspaceEnabled',
      'workbenchEnabled',
    ]);
    expect(JSON.stringify(values)).not.toContain('private');
  });

  it('is there without sandboxes when their settings cannot be read, or not in time', async () => {
    sandboxes.enabled.mockResolvedValueOnce(true);
    expect((await renderBootstrap(request())).sandboxWorkspaceEnabled).toBe(true);
    sandboxes.enabled.mockRejectedValueOnce(new Error('no database'));
    expect((await renderBootstrap(request())).sandboxWorkspaceEnabled).toBe(false);
    vi.useFakeTimers();
    sandboxes.enabled.mockReturnValueOnce(new Promise(() => {}));
    const late = renderBootstrap(request());
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await late).sandboxWorkspaceEnabled).toBe(false);
  });

  it('takes the host’s values over core’s, by request', async () => {
    host.renderBootstrap = async ({ headers }) => ({
      homeMode: 'lobby',
      school: headers.get('host'),
    });
    expect(await renderBootstrap(request({ host: 'north.example.com' }))).toMatchObject({
      homeMode: 'lobby',
      school: 'north.example.com',
    });
  });
});

describe('the home page gate', () => {
  const RUNTIME = {
    OPENMAIC_AGENT_RUNTIME_ENABLED: 'true',
    DATABASE_URL: 'postgres://placeholder',
  };
  const NAME = 'NEXT_PUBLIC_WORKBENCH_ENABLED';
  const PREVIOUS = 'NEXT_PUBLIC_PRO_WORKBENCH_ENABLED';

  it.each<[string, boolean, Record<string, string>]>([
    ['no flag is set', false, {}],
    ['only the runtime is configured', false, RUNTIME],
    ['the flag is explicitly off', false, { [NAME]: 'false', ...RUNTIME }],
    ['the new name is off', false, { [NAME]: 'false', [PREVIOUS]: 'true', ...RUNTIME }],
    ['the runtime is off', false, { [NAME]: 'true', DATABASE_URL: RUNTIME.DATABASE_URL }],
    ['there is no database', false, { [NAME]: 'true', OPENMAIC_AGENT_RUNTIME_ENABLED: 'true' }],
    ['the new name is on', true, { [NAME]: 'true', ...RUNTIME }],
    ['only the previous name is on', true, { [PREVIOUS]: 'true', ...RUNTIME }],
    ['the new name is empty', true, { [NAME]: '', [PREVIOUS]: 'true', ...RUNTIME }],
  ])('when %s: %s', async (_case, workbenchEnabled, env) => {
    for (const name of [NAME, PREVIOUS, ...Object.keys(RUNTIME)]) vi.stubEnv(name, env[name]);
    expect(await renderBootstrap(request())).toMatchObject({
      workbenchEnabled,
      homeMode: workbenchEnabled ? 'workspace' : 'classic',
    });
  });
});

describe('the head', () => {
  it('is core’s by default', async () => {
    const head = await renderHtmlHead(request());
    expect(head).toContain('<title>OpenMAIC</title>');
    expect(head).toContain('open-source');
    expect(head).toContain('width=device-width');
  });

  it('has the host’s tags in place of core’s, by request', async () => {
    host.renderHtmlHead = ({ headers }) =>
      `<title>${headers.get('host')}</title>\n<meta name="viewport" content="width=1024">`;
    const head = await renderHtmlHead(request({ host: 'north.example.com' }));
    expect(head).toContain('<title>north.example.com</title>');
    expect(head.match(/<title/g)).toHaveLength(1);
    expect(head.match(/name="viewport"/g)).toHaveLength(1);
    expect(head).toContain('name="description"');
    expect(head).toContain('rel="icon"');
  });
});

describe('what a Runtime serves browsers', () => {
  let directory: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-web-app-'));
    vi.spyOn(process, 'cwd').mockReturnValue(directory);
    vi.stubEnv('NODE_ENV', 'production');
    for (const name of ['HOST', 'PUBLIC', 'SERVICE_KEY'])
      vi.stubEnv(`OPENMAIC_RUNTIME_${name}`, undefined);
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
  const build = () => {
    fs.mkdirSync(path.join(directory, 'dist/web'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'dist/web/index.html'), '');
  };

  it('is nothing without a build, and no files in development', async () => {
    expect(await webApp()).toBeUndefined();
    vi.stubEnv('NODE_ENV', 'development');
    build();
    const extensions = await webApp();
    expect(extensions).toMatchObject({ renderBootstrap, renderHtmlHead });
    expect(extensions?.pageTemplate).toBe(path.join(directory, 'index.html'));
    expect(extensions).not.toHaveProperty('staticDir');
  });

  it('is the build, with the public settings it was made with', async () => {
    build();
    vi.stubEnv('NEXT_PUBLIC_TEST_A', 'of the server');
    vi.stubEnv('NEXT_PUBLIC_TEST_B', 'of the server');
    const settings = JSON.stringify({ NEXT_PUBLIC_TEST_A: 'of the build' });
    fs.writeFileSync(path.join(directory, 'dist/web/public-env.json'), settings);
    expect((await webApp())?.staticDir).toBe(path.join(directory, 'dist/web'));
    expect(process.env.NEXT_PUBLIC_TEST_A).toBe('of the build');
    expect(process.env.NEXT_PUBLIC_TEST_B).toBeUndefined();
  });

  it('is nothing where other machines reach it with a service key, unless it is public', async () => {
    build();
    vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', 'k'.repeat(40));
    expect(await webApp()).toBeDefined();
    vi.stubEnv('OPENMAIC_RUNTIME_HOST', '0.0.0.0');
    expect(await webApp()).toBeUndefined();
    vi.stubEnv('OPENMAIC_RUNTIME_PUBLIC', 'true');
    expect(await webApp()).toBeDefined();
  });
});

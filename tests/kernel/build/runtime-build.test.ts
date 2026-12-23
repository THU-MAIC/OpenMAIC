/** The build of the Runtime: which one is started, and that what it holds works. */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import nextConfig from '@/next.config';
import { bundle, EXTERNAL_PACKAGES } from '@/scripts/build-runtime.mjs';

const run = promisify(execFile);
const temporary: string[] = [];
afterAll(() => {
  for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true });
});

describe('what is started', () => {
  let root: string;
  const write = (file: string, contents: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), contents);
  };
  /** Start it, with what it printed and whether it was built first. */
  async function start() {
    const { stdout, stderr } = await run(process.execPath, ['runtime/run.mjs'], { cwd: root });
    return { said: stdout.trim(), built: /^Building/m.test(stderr), stderr };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic build é '));
    temporary.push(root);
    for (const file of ['runtime/run.mjs', 'runtime/bundle.mjs', 'scripts/build-runtime.mjs']) {
      write(file, fs.readFileSync(file, 'utf8'));
    }
    write('package.json', '{}');
    write('pnpm-lock.yaml', 'one');
    write('packages/part/index.ts', 'export const part = 1;');
    write(
      'runtime/main.ts',
      "import { part } from '../packages/part/index';\nconsole.log('version', part);",
    );
    write('launcher/child.ts', '');
    fs.symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'junction');
  });

  it('is built at the first start and after a change, not otherwise', async () => {
    expect(await start()).toMatchObject({ said: 'version 1', built: true });
    expect(await start()).toMatchObject({ said: 'version 1', built: false });

    // The same content with a new time, as after switching branches.
    fs.utimesSync(path.join(root, 'runtime/main.ts'), new Date(), new Date(Date.now() + 5_000));
    expect(await start()).toMatchObject({ built: false });

    write('packages/part/index.ts', 'export const part = 2;');
    expect(await start()).toMatchObject({ said: 'version 2', built: true });
    for (const file of ['package.json', 'pnpm-lock.yaml']) {
      write(file, '{ }');
      expect(await start(), file).toMatchObject({ built: true });
    }
    expect(await start()).toMatchObject({ said: 'version 2', built: false });
  });

  it('is whole for each of several started at once', async () => {
    const started = await Promise.all(Array.from({ length: 4 }, start));
    expect(started.map(({ said }) => said)).toEqual(Array(4).fill('version 1'));
    expect(await start()).toMatchObject({ said: 'version 1', built: false });
  });

  it('is the build there is where it cannot be built', async () => {
    await start();
    // Production dependencies only: no esbuild.
    fs.unlinkSync(path.join(root, 'node_modules'));
    expect(await start()).toMatchObject({ said: 'version 1', stderr: '' });
    write('packages/part/index.ts', 'export const part = 2;');
    expect(await start()).toMatchObject({
      said: 'version 1',
      stderr: expect.stringContaining('pnpm build:runtime'),
    });
    // No sources, as in an image.
    for (const part of ['packages', 'scripts', 'launcher', 'runtime/main.ts']) {
      fs.rmSync(path.join(root, part), { recursive: true });
    }
    expect(await start()).toMatchObject({ said: 'version 1', stderr: '' });

    fs.rmSync(path.join(root, 'dist'), { recursive: true });
    await expect(start()).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('pnpm build:runtime'),
    });
  });

  it('is nothing when the sources do not build', async () => {
    await start();
    write('packages/part/index.ts', 'export const part = ;');
    await expect(start()).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringMatching(/packages\/part\/index\.ts[^]*its build failed/),
    });
  });

  it('is the entry a host built', async () => {
    write('host/main.ts', "console.log('host');");
    await run(process.execPath, ['scripts/build-runtime.mjs', 'host/main.ts'], { cwd: root });
    expect(await start()).toMatchObject({ said: 'host', built: false });
    write('host/main.ts', "console.log('host 2');");
    expect(await start()).toMatchObject({ said: 'host 2', built: true });
  });

  it('refuses a worker it would leave behind', async () => {
    write('lib/worker.ts', 'export const start = (file: string) => new Worker(file);');
    write('runtime/main.ts', "import '../lib/worker';");
    await expect(start()).rejects.toMatchObject({
      stderr: expect.stringContaining('starts a worker the build does not recognize'),
    });
  });
});

it('leaves out the packages next.config.ts leaves out', () => {
  const next = nextConfig(PHASE_PRODUCTION_BUILD).serverExternalPackages!;
  expect(EXTERNAL_PACKAGES).toEqual(expect.arrayContaining(next));
  // Next leaves these out without being told. The last two are only named in
  // imports it does not follow.
  const list = fs.readFileSync('node_modules/next/dist/lib/server-external-packages.jsonc', 'utf8');
  const own = EXTERNAL_PACKAGES.filter((name) => !next.includes(name));
  expect(own.filter((name) => !list.includes(`"${name}"`))).toEqual([
    'undici',
    '@aws-sdk/credential-providers',
  ]);
});

it('parses a presentation, a scan and a PDF', { timeout: 60_000 }, async () => {
  // Inside the checkout, from where node_modules is found.
  fs.mkdirSync('dist', { recursive: true });
  const directory = fs.mkdtempSync(path.resolve('dist/test-parsers-'));
  temporary.push(directory);
  await bundle({ main: 'tests/kernel/build/_parsers.ts' }, directory);
  const { stdout } = await run(process.execPath, [path.join(directory, 'main.mjs')]);
  expect(JSON.parse(/^RESULT (.*)$/m.exec(stdout)![1])).toEqual({
    slides: expect.any(Number),
    rewritten: '![x](openmaic-derivative:img-1)',
    figures: ['data:image/png;base64,'],
    local: true,
  });
});

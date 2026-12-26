/**
 * The web app as a client of the Runtime, with nothing mocked but the model
 * behind its HTTP API: the production build, PostgreSQL, real event streams,
 * and the `openmaic` command following the same course. Once with `pnpm start`
 * starting the Runtime too, once with `pnpm runtime` next to it.
 *
 * Each mode starts servers of its own, so this needs the production build and
 * DATABASE_URL (CI has both; locally run `pnpm build` first).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';
import { Pool } from 'pg';

import { closeLoopbackServers } from '../../tests/helpers/loopback-servers';
import { startFakeModel } from '../../tests/kernel/server/_model';
import { uniqueStageId } from '../fixtures/server-seed';
import { createSettingsStorage } from '../fixtures/test-data/settings';
import { defaultTheme } from '../fixtures/test-data/slide-theme';
import { GenerationPreviewPage } from '../pages/generation-preview.page';
import { HomePage } from '../pages/home.page';

const ROOT = path.resolve(__dirname, '../..');
const DATABASE_URL = process.env.DATABASE_URL;
const built = fs.existsSync(path.join(ROOT, '.next/BUILD_ID'));

interface Program {
  child: ChildProcess;
  stdout(): string;
  output(): string;
  exited: Promise<number | null>;
}

const programs = new Set<Program>();

function run(args: string[], env: Record<string, string>): Program {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } as never,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let output = '';
  child.stdout!.on('data', (chunk) => {
    stdout += chunk;
    output += chunk;
  });
  child.stderr!.on('data', (chunk) => (output += chunk));
  const program: Program = {
    child,
    stdout: () => stdout,
    output: () => output,
    exited: new Promise((resolve) =>
      child.once('close', (code) => {
        programs.delete(program);
        resolve(code);
      }),
    ),
  };
  programs.add(program);
  return program;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function until(program: Program, ready: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (!(await ready().catch(() => false))) {
    if (program.child.exitCode !== null || Date.now() > deadline) {
      throw new Error(`Did not start:\n${program.output()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

for (const mode of ['together', 'separate'] as const) {
  test.describe(`with the Runtime and the web server started ${mode === 'together' ? 'together' : 'separately'}`, () => {
    test.describe.configure({ mode: 'serial', timeout: 120_000 });
    test.skip(!built || !DATABASE_URL, 'needs the production build and DATABASE_URL');

    const schema = `e2e_runtime_${mode}_${randomBytes(4).toString('hex')}`;
    let directory: string;
    let env: Record<string, string>;
    let admin: Pool;
    let origin: string;
    let web: Program;
    let runtime: Program | undefined;

    const connectionFile = () => env.OPENMAIC_RUNTIME_CONNECTION_FILE!;
    async function startRuntime() {
      runtime = run(['--enable-source-maps', 'runtime/run.mjs'], env);
      await until(runtime, async () => {
        const { pid } = JSON.parse(fs.readFileSync(connectionFile(), 'utf8')) as { pid: number };
        return pid === runtime!.child.pid;
      });
    }
    const openmaic = (...args: string[]) => run(['cli/openmaic.mjs', ...args, '--json'], env);

    test.beforeAll(async () => {
      test.setTimeout(180_000);
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-e2e-runtime-'));
      admin = new Pool({ connectionString: DATABASE_URL });
      await admin.query(`CREATE SCHEMA ${schema}`);
      // Slow enough to act while the outline is being written.
      const model = await startFakeModel(150);
      const config = path.join(directory, 'openmaic.yml');
      fs.writeFileSync(
        config,
        `providers:\n  fake:\n    preset: openai-compatible\n    baseUrl: ${model.baseUrl}\n    models: [fake]\nslots:\n  llm: fake:fake\n`,
      );
      const databaseUrl = new URL(DATABASE_URL!);
      databaseUrl.searchParams.set('options', `-c search_path=${schema}`);
      const [webPort, runtimePort] = [await freePort(), await freePort()];
      origin = `http://localhost:${webPort}`;
      env = {
        NODE_ENV: 'production',
        DATABASE_URL: databaseUrl.href,
        OPENMAIC_CONFIG: config,
        OPENMAIC_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
        OPENMAIC_RUNTIME_CONNECTION_FILE: path.join(directory, 'connection.json'),
        ALLOW_LOCAL_NETWORKS: 'true',
        // The browser and the command line act as the same owner.
        OWNER_SINGLE_USER: 'true',
        ...(mode === 'separate'
          ? {
              OPENMAIC_RUNTIME_PORT: String(runtimePort),
              OPENMAIC_RUNTIME_URL: `http://127.0.0.1:${runtimePort}`,
              OPENMAIC_RUNTIME_SERVICE_KEY: randomBytes(32).toString('base64url'),
            }
          : {}),
      };
      if (mode === 'separate') await startRuntime();
      web = run(['launcher/next.mjs', 'start', '-p', String(webPort)], env);
      await until(web, async () => (await fetch(`${origin}/api/v1/capabilities`)).ok);
    });

    test.afterAll(async () => {
      const running = [...programs];
      for (const { child } of running) child.kill('SIGTERM');
      await Promise.all(running.map(({ exited }) => exited));
      await closeLoopbackServers();
      await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin?.end();
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
    });

    /** The event streams the page holds open, and every address it called. */
    function watch(page: Page) {
      const open = new Map<unknown, string>();
      const called = new Set<string>();
      let most = 0;
      page.on('request', (request) => {
        const { pathname } = new URL(request.url());
        called.add(pathname);
        if (!/\/(events|notifications)$/.test(pathname)) return;
        open.set(request, pathname);
        most = Math.max(most, open.size);
      });
      page.on('requestfinished', (request) => open.delete(request));
      page.on('requestfailed', (request) => open.delete(request));
      // The browser drops what a page still sends while it is being replaced, and reports no
      // end for it. A new document starts at zero; a route change within one does not.
      let replacing = false;
      page.on('request', (request) => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) replacing = true;
      });
      page.on('framenavigated', (frame) => {
        if (!replacing || frame !== page.mainFrame()) return;
        replacing = false;
        open.clear();
      });
      return { open: () => [...open.values()], called, most: () => most };
    }

    async function startCourse(page: Page): Promise<string> {
      await page.addInitScript(
        (settings) => localStorage.setItem('maic:account:settings-storage', settings),
        createSettingsStorage({ reviewOutlineEnabled: true }),
      );
      const home = new HomePage(page);
      await page.goto(origin);
      await home.fillRequirement('Teach photosynthesis');
      await home.submit();
      await page.waitForURL(/\/generation-preview\?run=/);
      return new URL(page.url()).searchParams.get('run')!;
    }

    /** What `runs follow` printed: the whole log, each event once and in order. */
    async function expectFollowed(following: Program, page: Page, id: string) {
      expect(await following.exited, following.output()).toBe(0);
      const lines = following
        .stdout()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const { snapshot } = lines.at(-1) as { snapshot: { state: string; seq: number } };
      expect(snapshot.state).toBe('completed');
      expect(lines.slice(0, -1).map(({ seq }) => seq)).toEqual(
        Array.from({ length: snapshot.seq }, (_, index) => index + 1),
      );
      // The browser's client reads the same course.
      const seen = await page.request.get(`${origin}/api/v1/generations/${id}/snapshot`);
      expect(await seen.json()).toEqual(snapshot);
    }

    test('creates a course, goes on after a reload, confirms its outline and opens it', async ({
      page,
    }) => {
      const watched = watch(page);
      const id = await startCourse(page);
      const following = openmaic('runs', 'follow', id);
      const preview = new GenerationPreviewPage(page);
      await preview.waitForReviewOpportunity();
      await page.reload();
      await expect(preview.confirmOutlinesButton).toBeEnabled({ timeout: 30_000 });
      // It waits for its owner now: no connection is held for it, only the page's own.
      await expect.poll(watched.open).toEqual(['/api/v1/notifications']);

      await preview.confirmOutlines();
      await preview.waitForRedirectToClassroom();
      await expectFollowed(following, page, id);
      await page.goto(origin);
      await expect(page.getByText('Photosynthesis').first()).toBeVisible();
      await expect.poll(watched.open).toEqual(['/api/v1/notifications']);
      expect(watched.most()).toBeLessThanOrEqual(2);
      expect([...watched.called].filter((name) => name.startsWith('/api/generation-runs'))).toEqual(
        [],
      );
    });

    test('goes on by itself when the outline is confirmed from the command line', async ({
      page,
    }) => {
      const id = await startCourse(page);
      const following = openmaic('runs', 'follow', id);
      await expect(new GenerationPreviewPage(page).confirmOutlinesButton).toBeEnabled({
        timeout: 30_000,
      });
      expect(await openmaic('runs', 'confirm', id).exited).toBe(0);
      await new GenerationPreviewPage(page).waitForRedirectToClassroom();
      await expectFollowed(following, page, id);
    });

    test('shows a course that the command line started', async ({ page }) => {
      await page.goto(origin);
      const started = openmaic('generate', 'Teach the water cycle', '--outline-review', 'wait');
      expect(await started.exited, started.output()).toBe(0);
      const { id } = (JSON.parse(started.stdout()) as { resource: { id: string } }).resource;
      await page.goto(`${origin}/generation-preview?run=${id}`);
      await expect(new GenerationPreviewPage(page).confirmOutlinesButton).toBeEnabled({
        timeout: 30_000,
      });
      expect(await openmaic('runs', 'cancel', id).exited).toBe(0);
    });

    test('finishes and opens a course whose command line went away', async ({ page }) => {
      const watched = watch(page);
      const started = openmaic('generate', 'Teach the tides', '--follow');
      // It follows the generation once it has printed an event after the receipt.
      await expect.poll(() => started.stdout().split('\n').length).toBeGreaterThan(2);
      started.child.kill('SIGKILL');
      expect(await started.exited).not.toBe(0);
      const [receipt = ''] = started.stdout().split('\n');
      const { id } = (JSON.parse(receipt) as { resource: { id: string } }).resource;

      // Its outline waits for its owner, so it cannot be over before the page is there.
      await page.goto(`${origin}/generation-preview?run=${id}`);
      const preview = new GenerationPreviewPage(page);
      await expect(preview.confirmOutlinesButton).toBeEnabled({ timeout: 30_000 });
      await preview.confirmOutlines();
      await preview.waitForRedirectToClassroom();
      expect(watched.called).toContain(`/api/v1/generations/${id}/events`);
      await expect(page.getByText('Plants make sugar').first()).toBeVisible({ timeout: 30_000 });
      await expectFollowed(openmaic('runs', 'follow', id), page, id);
    });

    test('keeps an open editor current with what happens to its course elsewhere', async ({
      page,
    }) => {
      const watched = watch(page);
      await page.addInitScript(
        (settings) => {
          localStorage.setItem('maic:account:settings-storage', settings);
          localStorage.setItem('locale', 'en-US');
        },
        createSettingsStorage({ sidebarCollapsed: false }),
      );
      await page.goto(origin);
      const id = uniqueStageId('course-sync');
      const now = Date.now();
      const slide = (order: number, title: string) => ({
        id: `scene-${order}`,
        stageId: id,
        type: 'slide',
        title,
        order,
        content: {
          type: 'slide',
          canvas: {
            id: `slide-${order}`,
            viewportSize: 1000,
            viewportRatio: 0.5625,
            background: { type: 'solid', color: '#ffffff' },
            theme: defaultTheme,
            elements: [],
          },
        },
        createdAt: now,
        updatedAt: now,
      });
      const at = `${origin}/api/persistence/documents/${id}`;
      const { DSL_VERSION } = await import('@openmaic/dsl');
      const seeded = await page.request.post(`${origin}/api/v1/courses/${id}/create`, {
        headers: { 'idempotency-key': randomUUID() },
        data: {
          dslVersion: DSL_VERSION,
          stage: { id, name: 'Old name', createdAt: now, updatedAt: now },
          scenes: [slide(1, 'One'), slide(2, 'Two')],
          outline: { outlines: [], generationComplete: true, createdAt: now, updatedAt: now },
        },
      });
      expect(seeded.status()).toBe(202);
      const stored = async () =>
        (await (await page.request.get(at)).json()) as {
          stage: { name: string };
          scenes: unknown[];
        };

      await page.goto(`${origin}/classroom/${id}`);
      await page
        .getByRole('switch', { name: /edit course/i })
        .first()
        .click();
      await expect(page.getByTestId('edit-add-page').first()).toBeVisible({ timeout: 30_000 });
      await expect
        .poll(watched.open, { message: 'the page holds its one stream' })
        .toEqual(['/api/v1/notifications']);

      expect(await openmaic('courses', 'rename', id, 'New name').exited).toBe(0);
      const other = await page.request.post(`${origin}/api/v1/courses/${id}/edit`, {
        data: { scenes: [{ id: 'scene-2', content: slide(2, 'Two, rewritten') }] },
      });
      expect(other.ok()).toBe(true);
      await expect(page.getByText('Two, rewritten').first()).toBeVisible();

      // Adding a page keeps the name given elsewhere.
      await page.getByTestId('edit-add-page').first().click();
      const chooser = page.getByTestId('scene-type-chooser').getByRole('button').first();
      await chooser.click({ timeout: 2_000 }).catch(() => {});
      await expect.poll(async () => (await stored()).scenes.length).toBe(3);
      expect((await stored()).stage.name).toBe('New name');
      expect(watched.most()).toBe(1);
      expect([...watched.called].filter((name) => /\/(manifest|freshness)$/.test(name))).toEqual(
        [],
      );
    });

    if (mode === 'separate') {
      test('answers 503 while the Runtime is away and goes on when it is back', async ({
        page,
      }) => {
        const id = await startCourse(page);
        await new GenerationPreviewPage(page).waitForReviewOpportunity();
        runtime!.child.kill('SIGTERM');
        await runtime!.exited;
        expect(fs.existsSync(connectionFile())).toBe(false);
        const away = await page.request.get(`${origin}/api/v1/generations`);
        expect(away.status()).toBe(503);
        expect(await away.json()).toMatchObject({ error: { code: 'RUNTIME_UNAVAILABLE' } });

        await startRuntime();
        // The same page and the same web server.
        const preview = new GenerationPreviewPage(page);
        await expect(preview.confirmOutlinesButton).toBeEnabled({ timeout: 60_000 });
        await preview.confirmOutlines();
        await preview.waitForRedirectToClassroom();
        await expectFollowed(openmaic('runs', 'follow', id, '--after', '0'), page, id);
      });
    } else {
      test('stops with a page open, and removes its connection file', async ({ page }) => {
        await startCourse(page);
        await new GenerationPreviewPage(page).waitForReviewOpportunity();
        expect(fs.statSync(connectionFile()).mode & 0o777).toBe(0o600);
        const { token } = JSON.parse(fs.readFileSync(connectionFile(), 'utf8')) as {
          token: string;
        };
        const stopping = Date.now();
        web.child.kill('SIGTERM');
        expect(await web.exited).toBe(0);
        expect(Date.now() - stopping).toBeLessThan(20_000);
        expect(fs.existsSync(connectionFile())).toBe(false);
        expect(web.output()).not.toContain(token);
      });
    }
  });
}

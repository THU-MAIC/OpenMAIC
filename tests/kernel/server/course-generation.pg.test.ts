/**
 * A course generated through a real Runtime process, by a client that has the
 * generated SDK and the connection file and nothing else. The database is
 * PostgreSQL, the workers run in the process, and only the model is a fake,
 * behind its HTTP API.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createRuntimeClient,
  readFrames,
  type ConnectionFile,
  type GenerationEvent,
  type GenerationStreamFrame,
  type NotificationFrame,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';

import { bundle } from '@/scripts/build-runtime.mjs';

import { closeLoopbackServers } from '../../helpers/loopback-servers';
import { startFakeModel, type FakeModel } from './_model';

const SCHEMA = 'openmaic_runtime_course_test';
const BOOT_TIMEOUT_MS = 90_000;

// Inside the checkout, from where node_modules is found.
const hostBuild = path.resolve(`dist/test-host-${process.pid}`);

const isEvent = (frame: GenerationStreamFrame): frame is GenerationEvent => 'generationId' in frame;

describe.skipIf(!process.env.PG_CONTRACT_URL)('a course through the runtime process', () => {
  let directory: string;
  let env: Record<string, string>;
  let admin: Pool;
  let model: FakeModel;
  const resumeOutline = Promise.withResolvers<void>();
  let child: ChildProcess;
  let exited: Promise<number | null>;
  let output = '';
  let client: RuntimeClient;

  async function start(entry: string) {
    const file = env.OPENMAIC_RUNTIME_CONNECTION_FILE;
    // On Windows `kill` leaves the file of the runtime before this one behind.
    fs.rmSync(file, { force: true });
    output = '';
    child = spawn(process.execPath, ['--enable-source-maps', entry], {
      cwd: process.cwd(),
      env: env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout!.on('data', (chunk) => (output += chunk));
    child.stderr!.on('data', (chunk) => (output += chunk));
    exited = new Promise((resolve) => child.once('exit', resolve));
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    while (!fs.existsSync(file)) {
      if (child.exitCode !== null || Date.now() > deadline) {
        throw new Error(`The runtime did not start:\n${output}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const { url, token } = JSON.parse(fs.readFileSync(file, 'utf8')) as ConnectionFile;
    client = createRuntimeClient({ baseUrl: url, token });
  }

  beforeAll(async () => {
    // Here and not in the suite's body, which also runs when the suite is skipped.
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-runtime-course-'));
    const contractUrl = process.env.PG_CONTRACT_URL!;
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    model = await startFakeModel(0, undefined, resumeOutline.promise);
    const config = path.join(directory, 'openmaic.yml');
    fs.writeFileSync(
      config,
      [
        'providers:',
        '  fake:',
        '    preset: openai-compatible',
        `    baseUrl: ${model.baseUrl}`,
        '    models: [fake]',
        'slots:',
        '  llm: fake:fake',
        '',
      ].join('\n'),
    );
    const databaseUrl = new URL(contractUrl);
    databaseUrl.searchParams.set('options', `-c search_path=${SCHEMA}`);
    env = {
      PATH: process.env.PATH ?? '',
      HOME: directory,
      DATABASE_URL: databaseUrl.href,
      OPENMAIC_CONFIG: config,
      OPENMAIC_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
      OPENMAIC_RUNTIME_CONNECTION_FILE: path.join(directory, 'connection.json'),
      ALLOW_LOCAL_NETWORKS: 'true',
    };
    await start('runtime/run.mjs');
  }, BOOT_TIMEOUT_MS + 10_000);

  afterAll(async () => {
    child?.kill('SIGKILL');
    await exited;
    await closeLoopbackServers();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(hostBuild, { recursive: true, force: true });
  });

  it('starts, is followed across a disconnect, confirmed and completed', async () => {
    expect((await client.getCapabilities()).features).toEqual([
      'generations',
      'courses',
      'folders',
      'materials',
      'imports',
      'exports',
      'model-settings',
      'agents',
      'usage',
      'notifications',
      'profile',
      'preferences',
      'speech',
      'plans',
    ]);

    // One notification stream for the whole test, ended by the runtime's exit.
    const frames = readFrames<NotificationFrame>(await client.streamNotifications({}));
    // Courses already present at the first read are not announced. Start generation after it.
    expect((await frames.next()).value).toEqual({ type: 'caught_up', from: 0, seq: 0 });
    const notified: NotificationFrame[] = [];
    const notifications = (async () => {
      for await (const frame of frames) notified.push(frame);
    })();
    // Awaited at the end; a test that fails before that reports its own failure only.
    notifications.catch(() => {});

    const start = { idempotencyKey: 'course', body: { requirement: 'Teach photosynthesis' } };
    const [first, again] = await Promise.all([
      client.startGeneration(start),
      client.startGeneration(start),
    ]);
    expect(again.resource).toEqual(first.resource);
    expect([first.duplicate, again.duplicate].sort()).toEqual([false, true]);
    const { id } = first.resource;

    const events: GenerationEvent[] = [];
    /** Follow the events after the last one held, until `last` holds for one; then disconnect. */
    const follow = async (last: (event: GenerationEvent) => boolean) => {
      const afterSeq = events.at(-1)?.seq;
      const response = await client.streamGenerationEvents({ id, afterSeq });
      for await (const frame of readFrames<GenerationStreamFrame>(response)) {
        if (!isEvent(frame)) continue;
        events.push(frame);
        if (frame.type === 'step_failed') {
          throw new Error(`${JSON.stringify(frame.data)}\n${output}`);
        }
        if (last(frame)) return;
      }
      throw new Error(`The stream ended early:\n${output}`);
    };
    const inState = (state: string) => (event: GenerationEvent) =>
      event.type === 'state' && event.data.state === state;

    // Leave while the outline is still being written, then go on from there.
    try {
      await follow((event) => event.type === 'outline_item');
      expect((await client.getGenerationSnapshot({ id })).state).toBe('outlining');
    } finally {
      resumeOutline.resolve();
    }
    await follow(inState('awaiting_outline_confirmation'));

    const waiting = await client.getGenerationSnapshot({ id });
    expect(waiting.outline).toMatchObject({ revision: 1, courseTitle: 'Photosynthesis' });
    await client.confirmGenerationOutline({
      id,
      idempotencyKey: 'confirm',
      body: { outlineRevision: 1 },
    });
    await follow(inState('completed'));

    const completed = await client.getGenerationSnapshot({ id });
    expect(completed).toMatchObject({
      state: 'completed',
      stageId: expect.stringMatching(/^stage-/),
      progress: { scenesTotal: 2, scenesCompleted: 2 },
    });
    expect(completed.error).toBeNull();
    // Nothing lost or repeated across three connections.
    expect(events.map((event) => event.seq)).toEqual(
      Array.from({ length: completed.seq }, (_, index) => index + 1),
    );
    expect(model.unexpected).toEqual([]);

    // The notifications led to the same place.
    const changes = () => notified.filter((frame) => frame.type === 'resource_changed');
    const latest = (type: string) => changes().findLast((change) => change.resource.type === type);
    const settled = { resource: { type: 'generation', id }, resourceSeq: completed.seq };
    await expect.poll(() => latest('generation'), { timeout: 10_000 }).toMatchObject(settled);
    // And to the course, on the same stream.
    const course = await client.getCourseSnapshot({ id: completed.stageId! });
    await expect
      .poll(() => latest('course'), { timeout: 10_000 })
      .toMatchObject({ resource: { type: 'course', id: course.id }, resourceSeq: course.seq });
    expect(changes().map((change) => change.seq)).toEqual(changes().map((_, index) => index + 1));

    // Windows has no SIGTERM: `kill` ends the process at once.
    if (process.platform === 'win32') return;

    // Stopping ends the open stream cleanly, and does not wait for it.
    const stopped = performance.now();
    child.kill('SIGTERM');
    await notifications;
    // 128 + SIGTERM, how the exit hold of the workers ends the process.
    expect(await exited).toBe(143);
    expect(performance.now() - stopped).toBeLessThan(10_000);
  }, 90_000);

  it('asks the hooks of a host that built its own entry', async () => {
    child.kill('SIGTERM');
    await exited;
    await bundle({ main: 'tests/kernel/build/_host.ts' }, hostBuild);
    await start(path.join(hostBuild, 'main.mjs'));
    await expect(
      client.startGeneration({ idempotencyKey: 'refused', body: { requirement: 'Teach tides' } }),
    ).rejects.toMatchObject({ status: 402, code: 'NO_CREDITS' });
  }, 90_000);
});

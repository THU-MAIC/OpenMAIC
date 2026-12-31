/**
 * A course generated through a real Runtime process, by a client that has the
 * generated SDK and the connection file and nothing else. The database is
 * PostgreSQL, the workers run in the process, and only the model is a fake,
 * behind its HTTP API.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PgAgentSessionStore } from '@openmaic/storage/agent-session/pg';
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
import type { CourseTaskReceipt } from '@/lib/server/sessions/course-tasks';
import { nodePostgresTransaction } from '@/lib/server/agent-runtime/store';

import { slide } from '../../agent-runtime/course-task-pages';
import { closeLoopbackServers, startLoopback } from '../../helpers/loopback-servers';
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
  let foreignImage: string | undefined;
  let interruptAfterNarration = false;
  let illustrationTurns = 0;
  let ordinaryTurns = 0;

  async function start(entry: string) {
    const file = env.OPENMAIC_RUNTIME_CONNECTION_FILE;
    // On Windows `kill` leaves the file of the runtime before this one behind.
    fs.rmSync(file, { force: true });
    output = '';
    child = spawn(process.execPath, ['--enable-source-maps', entry], {
      cwd: process.cwd(),
      env: env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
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
    model = await startFakeModel(
      0,
      (messages) => {
        const transcript = JSON.stringify(messages);
        if (transcript.includes('Ordinary greeting')) {
          ordinaryTurns++;
          return { text: 'Hello.' };
        }
        const tools = messages.filter((message) => message.role === 'tool');
        const stageId = transcript.match(/Assigned stageId: ([\w-]+)/)?.[1];
        const canvas = slide.input.content.canvas;
        const illustratedPage = (src: string | undefined) => ({
          name: slide.name,
          input: {
            stageId,
            ...slide.input,
            content: {
              canvas: {
                ...canvas,
                elements: [
                  ...canvas.elements,
                  { type: 'image', src, left: 800, top: 20, width: 110, height: 110 },
                ],
              },
            },
          },
        });
        if (transcript.includes('Copy illustration')) {
          return { text: 'Working.', tool: illustratedPage(foreignImage) };
        }
        if (transcript.includes('Illustrate tides')) {
          illustrationTurns++;
          if (interruptAfterNarration && tools.length === 5) {
            // Crash after the narration transaction, before finish_course.
            interruptAfterNarration = false;
            child.kill('SIGKILL');
          }
          if (!tools.length && transcript.includes('already committed changes')) {
            return { text: 'Done.', tool: { name: 'finish_course', input: { total: 1 } } };
          }
          const src = JSON.stringify(tools).match(/src=(ast_[a-zA-Z0-9_-]+)/)?.[1];
          const tool = [
            { name: 'generate_image', input: { stageId, prompt: 'The Moon over water' } },
            // An invalid canvas must not require paying for the same image again.
            {
              name: slide.name,
              input: { stageId, ...slide.input, content: { elements: [{ type: 'text' }] } },
            },
            illustratedPage(src),
            {
              name: 'patch_stage',
              input: {
                stageId,
                target: '/scenes/1',
                intent: 'Use the allocated image',
                ops: [{ op: 'set', path: '/content/canvas/elements/3/src', value: src }],
              },
            },

            { name: 'generate_tts', input: { stageId, order: 1 } },
            { name: 'finish_course', input: { total: 1 } },
          ][tools.length];
          return { text: 'Working.', tool };
        }
        model.unexpected.push('Unexpected agent prompt');
        return { text: 'No answer.' };
      },
      resumeOutline.promise,
    );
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

  const entry = path.join(hostBuild, 'course.mjs');
  async function restart(withHost = true) {
    child.kill('SIGTERM');
    await exited;
    env.OPENMAIC_AGENT_RUNTIME_ENABLED = 'true';
    env.OPENMAIC_AGENT_RUNTIME_SCAN_INTERVAL_MS = '100';
    if (withHost && !fs.existsSync(entry))
      await bundle({ course: 'tests/kernel/build/_course-host.ts' }, hostBuild);
    await start(withHost ? entry : 'runtime/run.mjs');
  }

  async function task(operationId: string, text?: string): Promise<CourseTaskReceipt> {
    const reply = once(child, 'message', { signal: AbortSignal.timeout(10_000) });
    child.send({ operationId, text });
    const [receipt] = await reply;
    expect(receipt, output).toMatchObject({ operationId });
    return receipt;
  }

  it('resumes an illustrated course and runs ordinary work in the same host process', async () => {
    const calls: string[] = [];
    const services = await startLoopback((req, res) => {
      calls.push(req.url!);
      if (req.url === '/v1/images/generations') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                b64_json:
                  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
              },
            ],
          }),
        );
      } else if (req.url === '/v1/audio/speech') {
        res.writeHead(200, { 'content-type': 'audio/wav' });
        // One tenth of a second of silent 8 kHz mono PCM.
        res.end(
          Buffer.concat([
            Buffer.from(
              '524946466406000057415645666d74201000000001000100401f0000803e0000020010006461746140060000',
              'hex',
            ),
            Buffer.alloc(1600),
          ]),
        );
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    const baseUrl = services.origin + '/v1';
    const config = env.OPENMAIC_CONFIG;
    const original = fs.readFileSync(config, 'utf8');
    const providers = [
      '  pictures:',
      '    preset: openai-compatible-image',
      '    baseUrl: ' + baseUrl,
      '    models: [drawing]',
      '  speech:',
      '    preset: openai-tts',
      '    apiKey: fake',
      '    baseUrl: ' + baseUrl,
      '    models: [tts-1]',
      'slots:',
      '  image: pictures:drawing',
      '  tts: speech:tts-1',
    ].join('\n');
    fs.writeFileSync(config, original.replace('slots:', providers));
    const db = new Pool({ connectionString: env.DATABASE_URL });
    const store = new PgAgentSessionStore(db, { withTransaction: nodePostgresTransaction(db) });

    async function ordinary() {
      const prompt = 'Ordinary greeting';
      const { id } = await store.createSession({ ownerId: 'local', prompt, status: 'succeeded' });
      await store.setManualSessionTitle(id, 'local', prompt);
      await store.postUserMessage(id, { text: prompt });
      await expect
        .poll(async () => (await store.getSession(id))?.status, { timeout: 15_000 })
        .toBe('succeeded');
      expect(await store.readEventsAfter(id, 0)).toContainEqual(
        expect.objectContaining({
          type: 'session_start',
          data: expect.objectContaining({ pid: child.pid }),
        }),
      );
    }
    try {
      await restart();
      interruptAfterNarration = true;
      const created = await task('illustration', 'Illustrate tides');
      await expect.poll(() => interruptAfterNarration, { timeout: 15_000 }).toBe(false);
      await exited;
      await db.query('UPDATE agent_sessions SET lease_heartbeat_at=0 WHERE id=$1', [
        created.sessionId,
      ]);
      // An ordinary installation continues to process work without taking over
      // the older, expired lease for which it has no host authorization.
      await restart(false);
      await ordinary();
      expect(await store.getSession(created.sessionId)).toMatchObject({
        status: 'running',
        attempt: 1,
      });

      await restart();
      await ordinary();
      await expect
        .poll(async () => (await task('illustration')).state, { timeout: 15_000 })
        .toBe('completed');
      expect(await store.readEventsAfter(created.sessionId, 0)).toContainEqual(
        expect.objectContaining({
          type: 'session_resumed',
          attempt: 2,
          data: expect.objectContaining({ pid: child.pid }),
        }),
      );
      expect(illustrationTurns).toBe(7);
      expect(ordinaryTurns).toBe(2);
      expect(calls).toEqual(['/v1/images/generations', '/v1/audio/speech']);
      // An identical submission after the lost reply returns the durable result.
      const receipt = await task('illustration', 'Illustrate tides');
      expect(receipt).toMatchObject({
        stageId: created.stageId,
        sessionId: created.sessionId,
        state: 'completed',
        total: 1,
      });
      expect(receipt.summary).toEqual({
        slides: 1,
        quizzes: 0,
        interactive: 0,
        speech: 1,
        voiced: 1,
        images: 1,
        imageEnabled: true,
        ttsEnabled: true,
      });
      const assets = await db.query(
        'SELECT e.id,e.mime,e.committed_at FROM asset_entries e JOIN document_asset_refs r ON e.id=r.asset_id WHERE r.stage_id=$1 ORDER BY e.mime',
        [created.stageId],
      );
      expect(assets.rows.map((row) => row.mime)).toEqual(['audio/wav', 'image/png']);
      expect(assets.rows.every((row) => row.committed_at)).toBe(true);
      foreignImage = assets.rows[1].id;
      const other = await task('copy', 'Copy illustration');
      await expect
        .poll(async () => (await task('copy')).errorCode, { timeout: 10_000 })
        .toBe('TASK_FORBIDDEN');
      expect((await client.getCourseSnapshot({ id: other.stageId })).sceneCount).toBe(0);
      expect(await task('illustration')).toEqual(receipt);
      expect(calls).toHaveLength(2);
      expect(model.unexpected).toEqual([]);
    } finally {
      await db.end();
      fs.writeFileSync(config, original);
    }
  }, 90_000);
});

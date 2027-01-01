/**
 * The `openmaic` command as a user runs it: real CLI processes, the real
 * runtime process `openmaic serve` starts, and PostgreSQL. Only the model is
 * a fake, behind its HTTP API.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRuntimeClient, type ConnectionFile } from '@/runtime/contract/generated/sdk';

import { closeLoopbackServers } from '../helpers/loopback-servers';
import { startFakeModel, type AgentTurn } from '../kernel/server/_model';
import { startDatabaseProxy, type DatabaseProxy } from './_database-proxy';

const SCHEMA = 'openmaic_cli_smoke_test';
const BOOT_TIMEOUT_MS = 90_000;
/** `kill` ends a process at once there, whatever the signal: `serve` and its runtime are killed. */
const onWindows = process.platform === 'win32';
const itOnPosix = it.skipIf(onWindows);

type Line = Record<string, unknown>;

const LESSON = Array.from({ length: 60 }, (_, index) => `Leaf ${index} is green.`).join(' ');

/** Asks for the age first; once that is answered, explains. */
const agentTurn: AgentTurn = (messages) =>
  JSON.stringify(messages).includes('Middle school')
    ? { text: LESSON }
    : {
        text: 'One question first.',
        ask: {
          question: 'For which age?',
          options: [
            { id: 'primary', label: 'Primary school' },
            { id: 'middle', label: 'Middle school' },
          ],
        },
      };

interface Running {
  child: ChildProcess;
  /** What it printed with `--json`, so far. A line that is not JSON throws. */
  lines(): Line[];
  stdout(): string;
  stderr(): string;
  exited: Promise<number | null>;
}

describe.skipIf(!process.env.PG_CONTRACT_URL)('the openmaic command', () => {
  let directory: string;
  let file: string;
  let env: Record<string, string>;
  let admin: Pool;
  /** Between the runtime and PostgreSQL. */
  let database: DatabaseProxy;
  const children = new Map<ChildProcess, Promise<unknown>>();
  /** Every local token there was: none may be printed. */
  const tokens: string[] = [];

  function openmaic(args: string[], overrides: Record<string, string> = {}): Running {
    const child = spawn(process.execPath, [path.resolve('cli/openmaic.mjs'), ...args], {
      // Anywhere: the command finds its checkout itself.
      cwd: directory,
      env: { ...env, ...overrides } as Record<string, string> as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (chunk) => (stdout += chunk));
    child.stderr!.on('data', (chunk) => (stderr += chunk));
    const exited = new Promise<number | null>((resolve) =>
      child.once('close', (code) => {
        children.delete(child);
        resolve(code);
      }),
    );
    children.set(child, exited);
    return {
      child,
      stdout: () => stdout,
      stderr: () => stderr,
      lines: () =>
        stdout
          .slice(0, stdout.lastIndexOf('\n') + 1)
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Line),
      exited,
    };
  }

  /** Runs to its end with `--json`. */
  async function finished(args: string[], overrides?: Record<string, string>) {
    const running = openmaic([...args, '--json'], overrides);
    const code = await running.exited;
    for (const token of tokens) expect(running.stdout() + running.stderr()).not.toContain(token);
    return { code, lines: running.lines(), stderr: running.stderr() };
  }

  async function serve() {
    const server = openmaic(['serve', '--json']);
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    while (!server.lines().length) {
      if (server.child.exitCode !== null || Date.now() > deadline) {
        throw new Error(`The runtime did not start:\n${server.stderr()}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const connection = JSON.parse(fs.readFileSync(file, 'utf8')) as ConnectionFile;
    expect(server.lines()).toEqual([
      { status: 'started', url: connection.url, pid: connection.pid, connectionFile: file },
    ]);
    tokens.push(connection.token);
    return { ...server, connection };
  }

  let server: Awaited<ReturnType<typeof serve>>;

  /** Until `running` has printed an event of `type`; answers the generation's id. */
  async function printed(running: Running, type: string, state?: string): Promise<string> {
    const found = () =>
      running
        .lines()
        .find(
          (line) =>
            line.type === type && (!state || (line.data as Line | undefined)?.state === state),
        );
    await expect
      .poll(() => !!found() || running.child.exitCode !== null, { timeout: 60_000, interval: 5 })
      .toBe(true);
    if (!found()) throw new Error(`No ${type} event:\n${running.stdout()}${running.stderr()}`);
    return found()!.generationId as string;
  }

  const events = (...runs: Running[]) =>
    runs.flatMap((running) => running.lines()).filter((line) => 'generationId' in line);

  /** The events are the generation's whole log, each once and in order, up to its completion. */
  function expectWholeLog(list: Line[], last: Line | undefined) {
    expect(last).toMatchObject({
      type: 'snapshot',
      snapshot: { state: 'completed', progress: { scenesTotal: 2, scenesCompleted: 2 } },
    });
    const { seq } = last!.snapshot as { seq: number };
    expect(list.map((event) => event.seq)).toEqual(Array.from({ length: seq }, (_, i) => i + 1));
  }

  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-cli-smoke-'));
    file = path.join(directory, 'connection.json');
    admin = new Pool({ connectionString: process.env.PG_CONTRACT_URL! });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    // Slow enough to act while the outline is being written.
    const model = await startFakeModel(200, agentTurn);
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
    database = await startDatabaseProxy(process.env.PG_CONTRACT_URL!);
    const databaseUrl = new URL(database.url);
    databaseUrl.searchParams.set('options', `-c search_path=${SCHEMA}`);
    env = {
      PATH: process.env.PATH ?? '',
      HOME: directory,
      DATABASE_URL: databaseUrl.href,
      // A supplied database still uses the Runtime-only path, even with a local bin hint.
      OPENMAIC_PG_BIN: directory,
      OPENMAIC_CONFIG: config,
      OPENMAIC_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
      OPENMAIC_RUNTIME_CONNECTION_FILE: file,
      OPENMAIC_AGENT_RUNTIME_ENABLED: 'true',
      // No time to finish a message: a stop always cuts off the one being written.
      OPENMAIC_AGENT_RUNTIME_STOP_TIMEOUT_MS: '5000',
      ALLOW_LOCAL_NETWORKS: 'true',
    };
    server = await serve();
  }, BOOT_TIMEOUT_MS + 10_000);

  afterAll(async () => {
    // Not SIGKILL: `serve` passes the signal on to its runtime and waits for it.
    for (const child of children.keys()) child.kill('SIGTERM');
    await Promise.all(children.values());
    await closeLoopbackServers();
    await database?.close();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
    fs.rmSync(directory, { recursive: true, force: true });
  }, 60_000);

  it('does not start a second runtime', async () => {
    const { url, pid } = server.connection;
    expect(await finished(['serve'])).toMatchObject({
      code: 0,
      lines: [{ status: 'already_running', url, pid, connectionFile: file }],
    });
  });

  it('reads programming samples and refuses an unknown study without provisioning a sandbox', async () => {
    const samples = await finished(['studies', 'samples']);
    expect(samples.code).toBe(0);
    expect(samples.lines[0]?.samples).toContainEqual(
      expect.objectContaining({ ref: expect.objectContaining({ id: expect.any(String) }) }),
    );
    const missing = await finished(['studies', 'show', '00000000-0000-0000-0000-000000000000']);
    expect(missing.code).toBe(4);
    expect(missing.stderr).toContain('PBL_NOT_FOUND');
  }, 30_000);

  it('sends a guided message and requires confirmation before a restart', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    const turn = await finished([
      'studies',
      'message',
      id,
      'map',
      'Where next?',
      '--revision',
      '1',
    ]);
    expect(turn.code).toBe(4);
    expect(turn.stderr).toContain('PBL_NOT_FOUND');
    const restart = await finished(['studies', 'restart', id, '--revision', '1']);
    expect(restart.code).toBe(2);
    expect(restart.stderr).toContain('--yes');
  }, 30_000);

  it('follows a course to its end', async () => {
    const { code, lines } = await finished([
      ...['generate', 'Teach photosynthesis', '--follow'],
      ...['--outline-review', 'auto'],
    ]);
    expect(code).toBe(0);
    expect(lines[0]).toMatchObject({ duplicate: false, resource: { type: 'generation' } });
    expectWholeLog(lines.slice(1, -1), lines.at(-1));
  }, 60_000);

  it('goes on after the CLI was killed, and confirms the outline', async () => {
    const first = openmaic(['generate', 'Teach photosynthesis', '--follow', '--json']);
    const id = await printed(first, 'outline_item');
    first.child.kill('SIGKILL');
    await first.exited;
    const { seq } = events(first).at(-1) as { seq: number };

    const second = openmaic(['runs', 'follow', id, '--after', String(seq), '--json']);
    await printed(second, 'state', 'awaiting_outline_confirmation');
    await expect.poll(() => second.stderr()).toContain(`openmaic runs confirm ${id} --revision 1`);
    expect((await finished(['runs', 'list'])).lines).toMatchObject([
      { generations: [{ id, state: 'awaiting_outline_confirmation' }] },
    ]);
    expect(await finished(['runs', 'confirm', id, '--revision', '2'])).toMatchObject({
      code: 4,
      lines: [],
      stderr: expect.stringContaining('RUN_STATE_CONFLICT'),
    });
    expect(await finished(['runs', 'confirm', id])).toMatchObject({
      code: 0,
      lines: [{ duplicate: false, resource: { id } }],
    });
    expect(await second.exited).toBe(0);
    expectWholeLog(events(first, second), second.lines().at(-1));
  }, 60_000);

  it('keeps following across a restart of the runtime', async () => {
    const following = openmaic(['generate', 'Teach photosynthesis', '--follow', '--json']);
    const id = await printed(following, 'outline_item');
    const before = server.connection;
    server.child.kill('SIGTERM');
    const code = await server.exited;
    if (!onWindows) {
      expect(code).toBe(143);
      expect(fs.existsSync(file)).toBe(false);
    }
    // As a runtime that was killed leaves it: `serve` must not take it for a running one.
    fs.writeFileSync(file, JSON.stringify(before), { mode: 0o600 });
    server = await serve();
    expect(server.connection.token).not.toBe(before.token);

    await printed(following, 'state', 'awaiting_outline_confirmation');
    expect((await finished(['runs', 'confirm', id])).code).toBe(0);
    expect(await following.exited).toBe(0);
    expectWholeLog(events(following), following.lines().at(-1));
    // The outline was interrupted, and written again by the new process.
    expect(events(following).map(({ type }) => type)).toContain('outline_reset');
    expect(following.stderr()).toContain('Lost the runtime; connecting again...\nConnected again.');
    for (const token of tokens)
      expect(following.stdout() + following.stderr()).not.toContain(token);
  }, 120_000);

  /**
   * Runs `command` against a proxy of the runtime that passes everything on,
   * but cuts the connection instead of the first answer from `commandPath`.
   * Answers the keys that were sent there.
   */
  async function losingAnAnswer(
    commandPath: string,
    command: (overrides: Record<string, string>) => Promise<void>,
  ): Promise<unknown[]> {
    const { url } = server.connection;
    const keys: unknown[] = [];
    const proxy: Server = createServer((req, res) => {
      const isCommand = req.method === 'POST' && req.url === commandPath;
      if (isCommand) keys.push(req.headers['idempotency-key']);
      const lost = isCommand && keys.length === 1;
      const { method, headers } = req;
      const upstream = httpRequest(url + req.url, { method, headers }, (answer) => {
        if (lost) return void answer.resume().on('end', () => res.destroy());
        res.writeHead(answer.statusCode!, answer.headers);
        answer.pipe(res);
      });
      req.pipe(upstream);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const proxied = path.join(directory, 'proxied.json');
      const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      const contents = JSON.stringify({ ...server.connection, url: proxyUrl });
      fs.writeFileSync(proxied, contents, { mode: 0o600 });
      await command({ OPENMAIC_RUNTIME_CONNECTION_FILE: proxied });
      return keys;
    } finally {
      proxy.closeAllConnections();
      proxy.close();
    }
  }

  it('starts one course when the answer to a start is lost', async () => {
    const count = async () =>
      (await admin.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.generation_runs`)).rows[0].n;
    const before = await count();
    const keys = await losingAnAnswer('/v1/generations', async (overrides) => {
      const { code, lines } = await finished(['generate', 'Teach photosynthesis'], overrides);
      expect(code).toBe(0);
      expect(lines).toMatchObject([{ duplicate: true }]);
      expect(await count()).toBe(before + 1);
      const { id } = (lines[0]!.resource as Line) ?? {};
      expect((await finished(['runs', 'cancel', String(id)])).code).toBe(0);
      expect((await finished(['runs', 'follow', String(id)])).code).toBe(5);
    });
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  }, 60_000);

  it('files, renames and deletes courses', async () => {
    /** The id a command that was accepted answers with. */
    const accepted = async (...args: string[]) => {
      const { code, lines, stderr } = await finished(args);
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
      expect(lines).toMatchObject([{ duplicate: false, resource: { type: expect.any(String) } }]);
      return (lines[0]!.resource as { id: string }).id;
    };
    const courses = async () => {
      const { lines } = await finished(['courses', 'list']);
      expect(lines).toHaveLength(1);
      return lines[0]!.courses as Line[];
    };
    const listed = async (id: string) => (await courses()).find((course) => course.id === id);
    const refused = (code: string) => ({
      code: 4,
      lines: [],
      stderr: expect.stringContaining(code),
    });

    const folder = await accepted('folders', 'create', '生物');
    expect(await finished(['folders', 'create', '生物'])).toMatchObject(
      refused('FOLDER_NAME_DUPLICATE'),
    );
    await accepted('folders', 'rename', folder, '生物 🌱');
    expect((await finished(['folders', 'list'])).lines).toMatchObject([
      { folders: [{ id: folder, name: '生物 🌱' }] },
    ]);

    const id = await accepted('courses', 'create', 'Plants');
    await accepted('courses', 'rename', id, '光合作用');
    await accepted('courses', 'move', id, '--folder', folder);
    expect(await finished(['courses', 'move', id, '--folder', 'nope'])).toMatchObject(
      refused('FOLDER_NOT_FOUND'),
    );
    expect(await listed(id)).toMatchObject({ name: '光合作用', folderId: folder, sceneCount: 0 });
    expect((await finished(['courses', 'show', id])).lines).toMatchObject([
      { id, name: '光合作用', folderId: folder, scenes: [] },
    ]);
    const text = openmaic(['courses', 'list']);
    expect(await text.exited).toBe(0);
    expect(text.stdout()).toMatch(/^ID +PAGES +CHANGED +FOLDER +NAME\n/);
    expect(text.stdout()).toMatch(new RegExp(`^${id} .*  生物 🌱  光合作用$`, 'm'));

    // The folder goes; its course stays.
    await accepted('folders', 'delete', folder);
    const unfiled = await listed(id);
    expect(unfiled).toMatchObject({ name: '光合作用' });
    expect(unfiled).not.toHaveProperty('folderId');

    const file = path.join(directory, '光合 作用.maic.zip');
    expect(await finished(['export', id, '-o', file])).toMatchObject({
      code: 0,
      lines: [{ file, bytes: expect.any(Number), notices: { missingMedia: 0 } }],
    });
    // A ZIP file, whole to its end.
    const content = fs.readFileSync(file);
    expect(content.subarray(0, 4).toString('latin1')).toBe('PK\x03\x04');
    expect(content.subarray(-22, -18).toString('latin1')).toBe('PK\x05\x06');

    // Without --yes nothing is deleted.
    expect(await finished(['courses', 'delete', id])).toMatchObject({
      code: 2,
      lines: [],
      stderr: expect.stringContaining('光合作用 (0 pages)'),
    });
    expect(await listed(id)).toBeDefined();
    // Sent twice, a deletion is answered with its receipt, not with an unknown course.
    const keys = await losingAnAnswer(`/v1/courses/${id}/delete`, async (overrides) => {
      const { code, lines } = await finished(['courses', 'delete', id, '--yes'], overrides);
      expect({ code, lines }).toMatchObject({ code: 0, lines: [{ duplicate: true }] });
    });
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(await listed(id)).toBeUndefined();
    expect(await finished(['courses', 'show', id])).toMatchObject(refused('NOT_FOUND'));
  }, 60_000);

  itOnPosix(
    'answers a request that was under way when the runtime was stopped',
    async () => {
      const { url, token } = server.connection;
      const content = Buffer.alloc(1024, 'tides ');
      content.write('%PDF-1.7\n');
      const client = createRuntimeClient({ baseUrl: url, token });
      const { resource } = await client.registerMaterial({
        idempotencyKey: 'half-sent',
        body: { name: 'tides.pdf', bytes: content.byteLength },
      });
      const part = httpRequest(`${url}/v1/materials/${resource.id}/parts/1`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-length': content.byteLength },
      });
      const answered = once(part, 'response') as Promise<[IncomingMessage]>;
      part.write(content.subarray(0, 512));
      await new Promise((resolve) => setTimeout(resolve, 200));

      server.child.kill('SIGTERM');
      // Longer than the workers, which have nothing to do, take to stop.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      part.end(content.subarray(512));
      const [response] = await answered;
      response.resume();
      expect(response.statusCode).toBe(200);

      const answeredAt = Date.now();
      await server.exited;
      expect(Date.now() - answeredAt).toBeLessThan(3_000);
      server = await serve();
      expect((await finished(['materials', 'delete', resource.id, '--yes'])).code).toBe(0);
    },
    60_000,
  );

  it('changes the profile and shows it', async () => {
    const receipt = { duplicate: false, resource: { type: 'profile', id: 'profile' } };
    for (const args of [
      ['--nickname', 'Ada', '--bio', 'Photosynthèse 🌱'],
      ['--nickname', 'Grace'],
    ]) {
      expect(await finished(['profile', 'set', ...args])).toMatchObject({
        code: 0,
        lines: [receipt],
        stderr: '',
      });
    }
    expect((await finished(['profile', 'show'])).lines).toMatchObject([
      { seq: 2, nickname: 'Grace', bio: 'Photosynthèse 🌱', avatar: '' },
    ]);
  }, 60_000);

  it('uploads files, also across a restart of the runtime, and teaches from one', async () => {
    const folder = path.join(directory, '我的 课件');
    fs.mkdirSync(folder);
    const large = path.join(folder, '第 1 课.pdf');
    const content = Buffer.alloc(45 * 1024 ** 2, 'tides ');
    content.write('%PDF-1.7\n');
    fs.writeFileSync(large, content);

    const uploading = openmaic(['materials', 'upload', large, '--json']);
    await expect
      .poll(() => uploading.stderr(), { timeout: 30_000, interval: 5 })
      .toContain('Sent part 1 of 6');
    server.child.kill('SIGTERM');
    await server.exited;
    server = await serve();
    expect(await uploading.exited).toBe(0);
    expect(uploading.stderr()).toContain('Lost the runtime; connecting again...\nConnected again.');
    const { id } = uploading.lines()[0]!.resource as { id: string };
    expect((await finished(['materials', 'list'])).lines).toMatchObject([
      { materials: [{ id, name: '第 1 课.pdf', bytes: content.byteLength }] },
    ]);
    const copy = path.join(folder, '副本 1.pdf');
    expect((await finished(['materials', 'download', id, copy])).code).toBe(0);
    expect(fs.readFileSync(copy).equals(content)).toBe(true);
    // Never over a file that is there.
    expect((await finished(['materials', 'download', id, copy])).code).toBe(2);
    expect((await finished(['materials', 'rename', id, '潮汐'])).code).toBe(0);
    expect(await finished(['materials', 'delete', id])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('潮汐 (45.0 MB)'),
    });
    expect((await finished(['materials', 'delete', id, '--yes'])).code).toBe(0);
    expect((await finished(['materials', 'show', id])).code).toBe(4);

    const notes = path.join(folder, '笔记 notes.md');
    fs.writeFileSync(notes, '# Leaves\n\nLeaves are green.');
    // A file the runtime does not take: the one before it does not stay either.
    const unknown = path.join(folder, '资料 data.xyz');
    fs.writeFileSync(unknown, 'data');
    const files = ['--file', notes, '--file', unknown];
    expect((await finished(['generate', 'Teach this', ...files])).code).toBe(4);
    expect((await finished(['materials', 'list'])).lines).toMatchObject([{ materials: [] }]);

    const { code, lines } = await finished([
      ...['generate', 'Teach this', '--file', notes, '--follow', '--outline-review', 'auto'],
    ]);
    expect(code).toBe(0);
    const { input } = lines.at(-1)!.snapshot as { input: { materialIds: string[] } };
    expect(input.materialIds).toHaveLength(1);
    expect((await finished(['materials', 'show', input.materialIds[0]!])).lines).toMatchObject([
      { name: '笔记 notes.md', processing: 'done' },
    ]);
  }, 120_000);

  it('holds a conversation across a restart of the runtime', async () => {
    const asked = await finished(['sessions', 'new', 'Explain leaves', '--follow']);
    expect(asked.code).toBe(6);
    const { id } = asked.lines[0]!.resource as { id: string };
    const { question } = asked.lines.at(-1)!.snapshot as { question: { seq: number } };
    expect(question).toMatchObject({ question: 'For which age?' });
    expect(asked.stderr).toContain(
      `openmaic sessions answer ${id} --question ${question.seq} --option=primary --follow`,
    );

    const answer = ['sessions', 'answer', id, '--question', String(question.seq)];
    const following = openmaic([...answer, '--option=middle', '--follow']);
    await expect.poll(() => following.stdout(), { timeout: 30_000 }).toContain('Leaf 5 ');
    server.child.kill('SIGTERM');
    await server.exited;
    server = await serve();
    expect(await following.exited).toBe(0);
    expect(following.stderr()).toBe('\nLost the runtime; connecting again...\nConnected again.\n');
    // The agent wrote its message again from the start, after the part that was
    // cut off. A killed runtime (Windows) does not end that part, and then what
    // was printed of it is not repeated.
    const cutOff = following
      .stdout()
      .slice('> Middle school\n\n'.length, -`${LESSON}\n`.length)
      .trimEnd();
    expect(following.stdout()).toBe(`> Middle school\n\n${cutOff && `${cutOff}\n\n`}${LESSON}\n`);
    expect(LESSON.startsWith(cutOff)).toBe(true);
    expect(cutOff.length).toBeLessThan(LESSON.length);
    if (!onWindows) expect(cutOff).toContain('Leaf 5 ');
    expect(await finished([...answer, '--option=primary'])).toMatchObject({
      code: 4,
      stderr: expect.stringContaining('QUESTION_CLOSED'),
    });

    const sent = await finished(['sessions', 'send', id, 'Again']);
    const { seq } = sent.lines[0] as { seq: number };
    expect((await finished(['sessions', 'stop', id])).code).toBe(0);
    const stopped = await finished(['sessions', 'follow', id, '--after', String(seq - 1)]);
    expect(stopped.code).toBe(5);
    expect(stopped.lines[0]).toMatchObject({ seq, type: 'user_message', data: { text: 'Again' } });

    expect((await finished(['sessions', 'rename', id, '树叶'])).code).toBe(0);
    expect((await finished(['sessions', 'list'])).lines).toMatchObject([
      { sessions: [{ id, title: '树叶', status: 'cancelled', awaitingAnswer: false }] },
    ]);
    expect((await finished(['sessions', 'delete', id])).code).toBe(2);
    expect((await finished(['sessions', 'delete', id, '--yes'])).code).toBe(0);
    expect((await finished(['sessions', 'show', id])).stderr).toContain('NOT_FOUND');
    expect((await finished(['sessions', 'list'])).lines).toEqual([{ sessions: [] }]);
  }, 120_000);

  it.each([
    ['its connections are cut', 0],
    ['the database is away for a while', 3_000],
  ])(
    'goes on with a course and a conversation after %s',
    async (_, awayMs) => {
      const asked = await finished(['sessions', 'new', 'Explain leaves', '--follow']);
      const { id } = asked.lines[0]!.resource as { id: string };
      const { question } = asked.lines.at(-1)!.snapshot as { question: { seq: number } };
      const answer = ['sessions', 'answer', id, '--question', String(question.seq)];
      const talking = openmaic([...answer, '--option=middle', '--follow']);
      await expect.poll(() => talking.stdout(), { timeout: 30_000 }).toContain('Leaf 5 ');
      const generating = openmaic([
        ...['generate', 'Teach photosynthesis', '--follow', '--json'],
        ...['--outline-review', 'auto'],
      ]);
      await printed(generating, 'outline_item');

      const [out, err] = [server.stdout().length, server.stderr().length];
      await database.interrupt(awayMs);

      expect(await talking.exited).toBe(0);
      // Whole and once, after what was already printed of it.
      const text = talking.stdout().slice('> Middle school\n\n'.length);
      expect(text.endsWith(`${LESSON}\n`)).toBe(true);
      expect(LESSON.startsWith(text.slice(0, -`${LESSON}\n`.length).trimEnd())).toBe(true);
      const { rows } = await admin.query(
        `SELECT count(*)::int AS n FROM ${SCHEMA}.agent_session_events
       WHERE session_id = $1 AND type = 'message_end' AND data::text LIKE '%Leaf 59 is green.%'`,
        [id],
      );
      expect(rows).toEqual([{ n: 1 }]);

      expect(await generating.exited).toBe(0);
      const lines = generating.lines();
      expectWholeLog(lines.slice(1, -1), lines.at(-1));

      // The same process all along, which said once that the database was away.
      expect(server.child.exitCode).toBeNull();
      const log = server.stdout().slice(out) + server.stderr().slice(err);
      expect(log.match(/No connection to the database/g)).toHaveLength(1);
      expect(log.match(/Connected to the database again/g)).toHaveLength(1);
    },
    120_000,
  );

  it('adds, lists and removes a skill', async () => {
    const folder = path.join(directory, 'my skill sørøst');
    fs.mkdirSync(folder);
    const markdown =
      '---\nname: my-notes\ntitle: Søknotater\ndescription: Notes\n---\n\nTake notes.';
    fs.writeFileSync(path.join(folder, 'SKILL.md'), markdown);
    const added = await finished(['skills', 'add', folder]);
    expect(added).toMatchObject({ code: 0, lines: [{ resource: { type: 'skill' } }] });
    const { id } = added.lines[0]!.resource as { id: string };
    const own = async () => {
      const [list] = (await finished(['skills', 'list'])).lines as [{ skills: Line[] }];
      return list.skills.filter(({ source }) => source === 'user');
    };
    expect(await own()).toMatchObject([{ id, name: 'my-notes', title: 'Søknotater' }]);
    fs.writeFileSync(path.join(folder, 'SKILL.md'), `${markdown} More.`);
    expect(await finished(['skills', 'add', folder])).toMatchObject({
      code: 4,
      stderr: expect.stringContaining('SKILL_DUPLICATE'),
    });
    expect((await finished(['skills', 'remove', 'my-notes'])).code).toBe(0);
    expect(await own()).toEqual([]);
  }, 60_000);

  it('explains a wrong token without printing it', async () => {
    const wrong = path.join(directory, 'wrong.json');
    const token = 'not-the-token-of-this-runtime';
    fs.writeFileSync(wrong, JSON.stringify({ ...server.connection, token }), { mode: 0o600 });
    const { code, lines, stderr } = await finished(['runs', 'list'], {
      OPENMAIC_RUNTIME_CONNECTION_FILE: wrong,
    });
    expect({ code, lines }).toEqual({ code: 3, lines: [] });
    expect(stderr).toContain('refused the token');
    expect(stderr).not.toContain(token);
  });

  itOnPosix(
    'stops following on Ctrl-C, not the generation',
    async () => {
      const following = openmaic(['generate', 'Teach photosynthesis', '--follow', '--json']);
      const id = await printed(following, 'outline_item');
      // Twice, as it arrives under `pnpm openmaic`.
      following.child.kill('SIGINT');
      following.child.kill('SIGINT');
      expect(await following.exited).toBe(130);
      expect(following.stderr()).toMatch(new RegExp(`openmaic runs follow ${id} --after \\d+`));
      await expect
        .poll(async () => (await finished(['runs', 'show', id])).lines[0]?.state, {
          timeout: 30_000,
        })
        .toBe('awaiting_outline_confirmation');
    },
    60_000,
  );
});

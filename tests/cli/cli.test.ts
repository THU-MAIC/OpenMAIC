/**
 * The `openmaic` command line against a scripted runtime: what a real one
 * rarely does. `cli-smoke.pg.test.ts` runs it against a real one.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { contractProblem } from '@/cli/connection';
import { EXIT } from '@/cli/errors';
import { run } from '@/cli/run';
import { RUNTIME_ARGS } from '@/cli/serve';
import packageJson from '@/package.json';
import { CONTRACT_VERSION, type GenerationSnapshot } from '@/runtime/contract/generated/sdk';

import { closedPort, closeLoopbackServers, startLoopback } from '../helpers/loopback-servers';

const TOKEN = 'secret-local-token';
const ID = 'run-AAAAAAAAAAAAAAAA';

let directory: string;
let file: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-cli-'));
  file = path.join(directory, 'connection.json');
});

afterEach(async () => {
  await closeLoopbackServers();
  fs.rmSync(directory, { recursive: true, force: true });
});

function connect(url: string, token = TOKEN) {
  const contents = { version: 1, url, token, pid: 1, contractVersion: CONTRACT_VERSION };
  fs.writeFileSync(file, JSON.stringify(contents), { mode: 0o600 });
}

const openmaic = (...argv: string[]) => runWith(new AbortController().signal, argv);

async function runWith(signal: AbortSignal, argv: string[]) {
  const written = { stdout: '', stderr: '' };
  const code = await run(argv, {
    stdout: { write: (text) => (written.stdout += text) },
    stderr: { write: (text) => (written.stderr += text) },
    env: { OPENMAIC_RUNTIME_CONNECTION_FILE: file },
    signal,
    timings: { requestTimeoutMs: 2_000, firstDelayMs: 5, maxDelayMs: 20, giveUpAfterMs: 300 },
  });
  expect(written.stdout + written.stderr).not.toContain(TOKEN);
  return { code, ...written };
}

const lines = (text: string) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const capabilities = {
  contractVersion: CONTRACT_VERSION,
  runtimeVersion: '0.0.0',
  features: ['generations'],
  principal: {},
};

type Answer = (req: IncomingMessage, res: ServerResponse) => void;

/** A runtime that answers `answers` by path, and every request it got. */
async function fakeRuntime(answers: Record<string, Answer> = {}, reported: object = capabilities) {
  const requests: Array<{ path: string; key?: string; token?: string }> = [];
  const { origin } = await startLoopback((req, res) => {
    requests.push({
      path: `${req.method} ${req.url}`,
      key: req.headers['idempotency-key'] as string | undefined,
      token: req.headers.authorization,
    });
    if (req.url === '/v1/capabilities') return json(res, 200, reported);
    const answer = answers[req.url!.split('?')[0]!];
    if (answer) answer(req, res);
    else json(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  });
  return { origin, requests };
}

const receipt = (duplicate: boolean) => ({
  idempotencyKey: 'k',
  duplicate,
  resource: { type: 'generation', id: ID },
  seq: 1,
});

const snapshot = (fields: Partial<GenerationSnapshot>) =>
  ({
    id: ID,
    state: 'generating',
    step: null,
    seq: 1,
    input: { requirement: 'Teach photosynthesis' },
    outline: null,
    stageId: null,
    progress: { scenesTotal: 0, scenesCompleted: 0 },
    error: null,
    media: {},
    ...fields,
  }) as GenerationSnapshot;

const event = (seq: number, type: string, data: object = {}) => ({
  generationId: ID,
  seq,
  ts: 0,
  type,
  data,
  phase: 'live',
});

function stream(res: ServerResponse, frames: object[], end = true) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
  if (end) res.end();
}

describe('finding the runtime', () => {
  it('says how to start one when there is no connection file', async () => {
    const { code, stderr } = await openmaic('runs', 'list');
    expect(code).toBe(EXIT.connection);
    expect(stderr).toContain('openmaic serve');
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a connection file other users can access',
    async () => {
      const { origin, requests } = await fakeRuntime();
      connect(origin);
      for (const mode of [0o640, 0o604]) {
        fs.chmodSync(file, mode);
        const { code, stderr } = await openmaic('runs', 'list');
        expect(code).toBe(EXIT.connection);
        expect(stderr).toContain(`chmod 600 '${file}'`);
      }
      expect(requests).toEqual([]);
    },
  );

  it.runIf(process.platform === 'win32')(
    'only reads a connection file that is private to this account',
    async () => {
      const { origin, requests } = await fakeRuntime();
      connect(origin, 'test-token');
      execFileSync('icacls', [file, '/grant', '*S-1-1-0:R'], { stdio: 'ignore' });
      const { code, stderr } = await openmaic('runs', 'list');
      expect(code).toBe(EXIT.connection);
      expect(stderr).toContain(`icacls "${file}" /reset`);
      expect(stderr).not.toContain('test-token');
      expect(requests).toEqual([]);
    },
  );

  it('never repeats what a broken connection file holds', async () => {
    const url = 'http://127.0.0.1:1';
    for (const text of [
      TOKEN,
      `{"token":"${TOKEN}",}`,
      JSON.stringify({ version: 1, url, pid: 1, token: `${TOKEN}\n` }),
      JSON.stringify({ version: 1, url: 'file:///tmp', pid: 1, token: TOKEN }),
      'null',
    ]) {
      fs.writeFileSync(file, text, { mode: 0o600 });
      expect((await openmaic('runs', 'list')).code).toBe(EXIT.connection);
    }
  });

  it('gives up at once on a runtime that is not there', async () => {
    connect(`http://127.0.0.1:${await closedPort()}`);
    const { code, stderr } = await openmaic('generate', 'x');
    expect(code).toBe(EXIT.connection);
    expect(stderr).toContain('Cannot reach the runtime');
  });

  it('tells a refused token and another program from a runtime', async () => {
    const refusing = await startLoopback((_req, res) =>
      json(res, 401, { error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } }),
    );
    connect(refusing.origin);
    expect(await openmaic('runs', 'list')).toMatchObject({
      code: EXIT.connection,
      stderr: expect.stringContaining('refused the token'),
    });
    connect((await startLoopback((_req, res) => void res.end('<html>'))).origin);
    expect(await openmaic('runs', 'list')).toMatchObject({
      code: EXIT.connection,
      stderr: expect.stringContaining('is not an OpenMAIC runtime'),
    });
  });

  it.each([
    [{ ...capabilities, contractVersion: '0.1.0' }, /contract 0\.1\.0.*Restart the runtime/],
    [{ ...capabilities, contractVersion: '9.0.0' }, /contract 9\.0\.0.*Update this CLI/],
    [{ ...capabilities, features: ['other'] }, /does not offer "generations"/],
  ])('checks the capabilities before anything else: %#', async (reported, message) => {
    const { origin, requests } = await fakeRuntime({}, reported);
    connect(origin);
    const { code, stderr } = await openmaic('generate', 'x');
    expect(code).toBe(EXIT.connection);
    expect(stderr).toMatch(message);
    expect(requests.map((request) => request.path)).toEqual(['GET /v1/capabilities']);
  });

  it('accepts a later minor version of the same contract', () => {
    expect(contractProblem('0.4.0', '0.4.0')).toBeNull();
    expect(contractProblem('0.12.3', '0.4.0')).toBeNull();
    expect(contractProblem('0.3.9', '0.4.0')).toMatch(/Restart/);
    expect(contractProblem('1.4.0', '0.4.0')).toMatch(/Update/);
    expect(contractProblem('1.0.0', '2.1.0')).toMatch(/Restart/);
  });
});

describe('one command, one key', () => {
  it('sends the same key again to the runtime that came back', async () => {
    const restarted = await fakeRuntime({
      '/v1/generations': (_req, res) => json(res, 202, receipt(true)),
    });
    const first = await fakeRuntime({
      '/v1/generations': (_req, res) => {
        // Accepted, but the answer is lost with the process.
        connect(restarted.origin, `${TOKEN}-2`);
        res.destroy();
      },
    });
    connect(first.origin);
    const { code, stdout } = await openmaic('generate', 'x');
    expect({ code, stdout }).toEqual({ code: EXIT.ok, stdout: `${ID}\n` });
    const start = restarted.requests[1]!;
    expect(start.path).toBe('POST /v1/generations');
    expect(start.token).toBe(`Bearer ${TOKEN}-2`);
    expect(start.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(start.key).toBe(first.requests[1]!.key);
  });

  it('stops trying after a while', async () => {
    const { origin, requests } = await fakeRuntime({
      '/v1/generations': (_req, res) => void res.destroy(),
    });
    connect(origin);
    const { code, stderr } = await openmaic('generate', 'x');
    expect(code).toBe(EXIT.connection);
    expect(stderr).toMatch(/did not come back/);
    const keys = requests.flatMap(({ key }) => key ?? []);
    expect(keys.length).toBeGreaterThan(2);
    expect(new Set(keys).size).toBe(1);
  });

  it('reports a refusal once, with its code', async () => {
    const { origin, requests } = await fakeRuntime({
      '/v1/generations': (_req, res) =>
        json(res, 429, { error: { code: 'ACTIVE_RUN_LIMIT', message: 'Too many \u001b[31mruns' } }),
    });
    connect(origin);
    const { code, stdout, stderr } = await openmaic('generate', 'x', '--json');
    expect({ code, stdout }).toEqual({ code: EXIT.refused, stdout: '' });
    expect(stderr).toBe(
      'Error: The runtime refused this (ACTIVE_RUN_LIMIT)\nDetails: Too many  [31mruns\n',
    );
    expect(requests).toHaveLength(2);
  });

  it('says that nothing was started when the runtime could not check a start', async () => {
    const { origin } = await fakeRuntime({
      '/v1/generations': (_req, res) =>
        json(res, 500, { error: { code: 'START_CHECK_FAILED', message: 'raw words' } }),
    });
    connect(origin);
    const { code, stdout, stderr } = await openmaic('generate', 'x');
    expect({ code, stdout }).toEqual({ code: EXIT.refused, stdout: '' });
    expect(stderr).toMatch(/nothing was started \(START_CHECK_FAILED\)\nStart it again/);
  });
});

describe('following', () => {
  it('stops, and says why, once its identity was merged into an account', async () => {
    const { origin, requests } = await fakeRuntime({
      [`/v1/generations/${ID}/snapshot`]: (_req, res) => json(res, 200, snapshot({})),
      [`/v1/generations/${ID}/events`]: (_req, res) =>
        json(res, 403, { error: { code: 'OWNER_RETIRED', message: 'merged' } }),
    });
    connect(origin);
    const { code, stderr } = await openmaic('runs', 'follow', ID);
    expect(code).toBe(EXIT.refused);
    expect(stderr).toMatch(
      /merged into an account.*\(OWNER_RETIRED\)\n.*signed in to that account/,
    );
    expect(requests.filter(({ path }) => path.includes('/events'))).toHaveLength(1);
  });

  const events = `/v1/generations/${ID}/events`;
  const current = `/v1/generations/${ID}/snapshot`;

  it('goes on after the last event it got, and prints none twice', async () => {
    const streams = [
      [event(1, 'step_started'), { type: 'caught_up', from: 0, seq: 1 }, event(2, 'step_started')],
      // Overlaps, as a runtime never should.
      [event(2, 'step_started'), event(3, 'state', { state: 'completed' })],
    ];
    const { origin, requests } = await fakeRuntime({
      [events]: (_req, res) =>
        stream(res, [...(streams.shift() ?? []), { type: 'caught_up', from: 0, seq: 3 }]),
      [current]: (_req, res) =>
        json(res, 200, snapshot(streams.length ? {} : { state: 'completed', seq: 3 })),
    });
    connect(origin);
    const { code, stdout, stderr } = await openmaic('runs', 'follow', ID, '--json');
    expect(code).toBe(EXIT.ok);
    const printed = lines(stdout);
    expect(printed.flatMap(({ seq }) => seq ?? [])).toEqual([1, 2, 3]);
    expect(printed.at(-1)).toMatchObject({ type: 'snapshot', snapshot: { state: 'completed' } });
    expect(requests.filter(({ path: p }) => p.includes('/events')).map((r) => r.path)).toEqual([
      `GET ${events}?afterSeq=0`,
      `GET ${events}?afterSeq=2`,
    ]);
    expect(stderr).toBe('Lost the runtime; connecting again...\nConnected again.\n');
  });

  it('reads the snapshot again when the events it needs are gone', async () => {
    const { origin } = await fakeRuntime({
      [events]: (_req, res) =>
        stream(res, [
          { type: 'resync', reason: 'compacted', from: 0, oldestSeq: 33 },
          event(33, 'completed', { stageId: 'stage-1' }),
          event(34, 'state', { state: 'completed' }),
          { type: 'caught_up', from: 0, seq: 34 },
        ]),
      [current]: (_req, res) => json(res, 200, snapshot({ state: 'completed', seq: 34 })),
    });
    connect(origin);
    const machine = await openmaic('runs', 'follow', ID, '--json');
    expect(machine.code).toBe(EXIT.ok);
    expect(lines(machine.stdout).map(({ type }) => type)).toEqual([
      'resync',
      'snapshot',
      'completed',
      'state',
      'snapshot',
    ]);
    const human = await openmaic('runs', 'follow', ID);
    expect(human.stderr).toContain('events 1 to 32 are no longer kept');
    expect(human.stdout).toContain('State: completed');
  });

  it('says what to do when the outline starts to wait', async () => {
    let reads = 0;
    const waiting = { state: 'awaiting_outline_confirmation', seq: 1 } as const;
    const outline = { revision: 4, outlines: [] } as unknown as GenerationSnapshot['outline'];
    const { origin } = await fakeRuntime({
      [events]: (_req, res) =>
        stream(res, [
          event(1, 'state', { state: 'awaiting_outline_confirmation' }),
          { type: 'caught_up', from: 0, seq: 1 },
          // Somebody held the countdown on the web, then cancelled.
          event(2, 'outline_review', { outlineReview: 'wait' }),
          event(3, 'state', { state: 'ended' }),
        ]),
      [current]: (_req, res) => {
        reads += 1;
        if (reads === 1) {
          const outlineAutoConfirmAt = new Date().toISOString();
          return json(res, 200, snapshot({ ...waiting, outline, outlineAutoConfirmAt }));
        }
        if (reads === 2) return json(res, 200, snapshot({ ...waiting, outline, seq: 2 }));
        json(res, 200, snapshot({ state: 'ended', seq: 3 }));
      },
    });
    connect(origin);
    const { code, stderr } = await openmaic('runs', 'follow', ID);
    expect(code).toBe(EXIT.unfinished);
    expect(stderr.match(/openmaic runs confirm/g)).toHaveLength(1);
    expect(stderr).toContain(`openmaic runs confirm ${ID} --revision 4`);
  });

  it('ends with the failure of a paused generation, not of one tried again since', async () => {
    const error = { step: 'outline', message: 'No credit' };
    let paused = false;
    const { origin } = await fakeRuntime({
      [events]: (_req, res) => {
        stream(
          res,
          [
            event(1, 'step_failed', error),
            event(2, 'state', { state: 'paused' }),
            event(3, 'state', { state: 'outlining' }),
            { type: 'caught_up', from: 0, seq: 3 },
          ],
          false,
        );
        setTimeout(() => {
          paused = true;
          res.end(`data: ${JSON.stringify(event(4, 'state', { state: 'paused' }))}\n\n`);
        }, 50);
      },
      [current]: (_req, res) =>
        json(
          res,
          200,
          snapshot(paused ? { state: 'paused', seq: 4, error } : { state: 'outlining', seq: 3 }),
        ),
    });
    connect(origin);
    const { code, stdout, stderr } = await openmaic('runs', 'follow', ID);
    expect(code).toBe(EXIT.unfinished);
    expect(stdout.trim().split('\n')).toHaveLength(4);
    expect(stderr).toContain('No credit');
    expect(stderr).toContain(`openmaic runs retry ${ID}`);
  });
});

describe('the command line', () => {
  it.each([
    [[]],
    [['nope']],
    [['runs']],
    [['runs', 'follow']],
    [['generate', 'two', 'words']],
    [['generate', ' ']],
    [['generate', 'x', '--outline-review', 'never']],
    [['runs', 'follow', ID, '--after', 'x']],
    [['runs', 'list', '--unknown']],
  ])('answers %j with a usage error', async (argv) => {
    expect(await openmaic(...argv)).toMatchObject({ code: EXIT.usage, stdout: '' });
  });

  it('prints its help on request', async () => {
    expect(await openmaic('runs', '--help')).toMatchObject({
      code: EXIT.ok,
      stdout: expect.stringContaining('Exit codes'),
    });
  });

  it('starts no runtime when interrupted while it looks for one', async () => {
    const interrupted = new AbortController();
    const { origin } = await startLoopback(() => interrupted.abort());
    connect(origin);
    expect(await runWith(interrupted.signal, ['serve'])).toMatchObject({
      code: EXIT.interrupted,
      stdout: '',
    });
  });

  it('starts the runtime as `pnpm runtime` does', () => {
    expect(['node', ...RUNTIME_ARGS].join(' ')).toBe(packageJson.scripts.runtime);
  });
});

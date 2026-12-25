/**
 * `openmaic class ask` against a scripted runtime: what the classroom and the
 * connection do in an order a real one cannot be made to.
 * `classroom.pg.test.ts` runs it against the real operations.
 */
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { EXIT } from '@/cli/errors';
import { run } from '@/cli/run';
import { CONTRACT_VERSION, type StartClassroomChatBody } from '@/runtime/contract/generated/sdk';

import { closeLoopbackServers, startLoopback } from '../helpers/loopback-servers';

const COURSE = 'GET /v1/courses/c1/snapshot';
const START = 'POST /v1/classroom-chats';
const EVENTS = 'GET /v1/classroom-chats/q1/events';
const SNAPSHOT = 'GET /v1/classroom-chats/q1/snapshot';
const STOP = 'POST /v1/classroom-chats/q1/stop';

let directory: string;
let file: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-cli-classroom-'));
  file = path.join(directory, 'connection.json');
});

afterEach(async () => {
  await closeLoopbackServers();
  fs.rmSync(directory, { recursive: true, force: true });
});

/** Aborts, as Ctrl-C does, once stdout holds `until`. */
async function openmaic(argv: string[], until?: string) {
  const interrupt = new AbortController();
  const written = { stdout: '', stderr: '' };
  const code = await run(argv, {
    stdout: {
      write: (text) => {
        written.stdout += text;
        if (until && written.stdout.includes(until)) interrupt.abort();
      },
    },
    stderr: { write: (text) => (written.stderr += text) },
    env: { OPENMAIC_RUNTIME_CONNECTION_FILE: file },
    signal: interrupt.signal,
    timings: { requestTimeoutMs: 2_000, firstDelayMs: 5, maxDelayMs: 20, giveUpAfterMs: 300 },
  });
  return { code, ...written };
}
const ask = (...options: string[]) => openmaic(['class', 'ask', 'c1', 'Why green?', ...options]);

type Answer = readonly [status: number, body: unknown] | ((res: ServerResponse) => void);

const receipt = {
  ...{ idempotencyKey: 'k', duplicate: false, seq: 1 },
  resource: { type: 'classroom_chat', id: 'q1' },
};
const scenes = [
  { id: 's1', title: 'Light', type: 'slide' },
  { id: 's2', title: 'Leaves', type: 'slide' },
  { id: '1', title: 'A number for an id', type: 'slide' },
];

/** A runtime with these answers. Of a list, each request takes the next one, and the last one stays. */
async function runtime(answers: Record<string, Answer | Answer[]>, features = ['classroom-chats']) {
  const requests: Array<{ at: string; query: string; key?: unknown; body?: unknown }> = [];
  const all: Record<string, Answer | Answer[]> = {
    [COURSE]: [200, { id: 'c1', seq: 1, name: 'Plants', scenes }],
    [START]: [202, receipt],
    [STOP]: [202, { ...receipt, seq: 9 }],
    ...answers,
  };
  const { origin } = await startLoopback((req, res, bytes) => {
    const [at = '', query = ''] = `${req.method} ${req.url}`.split('?');
    if (at === 'GET /v1/capabilities') {
      const versions = { contractVersion: CONTRACT_VERSION, runtimeVersion: '0.0.0' };
      return json(res, 200, { ...versions, features, principal: {} });
    }
    const before = requests.filter((request) => request.at === at).length;
    const body = bytes.length ? (JSON.parse(bytes.toString()) as unknown) : undefined;
    requests.push({ at, query, key: req.headers['idempotency-key'], body });
    const found = all[at] ?? refusal(404, 'NOT_FOUND');
    const isList = Array.isArray(found) && typeof found[0] !== 'number';
    const answer = (isList ? (found[before] ?? found.at(-1)) : found) as Answer;
    if (typeof answer === 'function') answer(res);
    else json(res, answer[0], answer[1]);
  });
  const contents = { version: 1, url: origin, token: 'secret', pid: 1, contractVersion: '0' };
  fs.writeFileSync(file, JSON.stringify(contents), { mode: 0o600 });
  return requests;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const refusal = (status: number, code: string): Answer => [
  status,
  { error: { code, message: 'Said by the runtime' } },
];

const stream =
  (frames: object[], end = false): Answer =>
  (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
    if (end) res.end();
  };

const state = { id: 'q1', turnSeq: 1, controlSeq: 1, phase: 'live' };
const opened = {
  ...{ ...state, type: 'turn_started', seq: 1, kind: 'question', question: 'Why green?' },
  previousPosition: null,
};
const caughtUp = (from: number, seq: number) => ({ type: 'caught_up', from, seq });
const fragment = (seq: number, text: string, messageId = 'm1', agentId = 'default-1') => ({
  ...{ seq, event: 1, messageId, agentId, text },
});
const turn = (seq: number, status: string, fragments: object[] = [], more: object = {}) => ({
  ...{ ...state, type: 'turn', seq, status, position: null, fragments, ...more },
});

it('asks about the first page and prints who speaks, then the text as it comes', async () => {
  const requests = await runtime({
    [EVENTS]: stream([
      opened,
      caughtUp(0, 1),
      turn(2, 'running', [fragment(2, 'Leaves\u001b[31m hold ')]),
      turn(4, 'running', [fragment(4, 'chlorophyll.'), fragment(5, 'I agree.', 'm2', 'a\n2')]),
      turn(6, 'generated'),
    ]),
  });
  expect(await ask()).toEqual({
    code: EXIT.ok,
    stdout: 'AI teacher: Leaves[31m hold chlorophyll.\n\na 2: I agree.\n',
    stderr: '',
  });
  expect(requests.map(({ at }) => at)).toEqual([COURSE, START, EVENTS]);
  expect(requests[1]!.body).toEqual({
    ...{ courseId: 'c1', kind: 'question', question: 'Why green?' },
    controllerToken: expect.stringMatching(/^[\w-]{43}$/),
    selection: { sceneId: 's1', agents: [{ source: 'builtin', id: 'default-1' }] },
  });
});

it.each([
  ['s2', 's2'],
  ['2', 's2'],
  // An id goes before a number.
  ['1', '1'],
])('asks about the page %s', async (page, sceneId) => {
  const requests = await runtime({
    [EVENTS]: stream([turn(2, 'generated', [fragment(2, 'x')]), caughtUp(0, 2)]),
  });
  expect((await ask('--page', page)).code).toBe(EXIT.ok);
  const { selection } = requests[1]!.body as StartClassroomChatBody;
  expect(selection.sceneId).toBe(sceneId);
});

it('sends no question that cannot be asked', async () => {
  const requests = await runtime({});
  for (const page of ['0', '4', 'nope']) {
    const { code, stderr } = await ask('--page', page);
    expect(code).toBe(EXIT.usage);
    expect(stderr).toBe(
      `Error: The course has no page ${page}\nSee its pages with: openmaic courses show c1\n`,
    );
  }
  expect((await openmaic(['class', 'ask', 'c1', ' '])).code).toBe(EXIT.usage);
  expect((await openmaic(['class', 'ask', 'c1', 'Why', 'green?'])).code).toBe(EXIT.usage);
  expect(await openmaic(['class', 'ask', 'c2', 'Why?'])).toMatchObject({
    code: EXIT.refused,
    stderr: expect.stringMatching(/^Error: There is no such course in this library/),
  });
  await runtime({ [COURSE]: [200, { id: 'c1', seq: 1, name: 'Empty', scenes: [] }] });
  expect((await ask()).code).toBe(EXIT.refused);
  await runtime({}, ['courses']);
  expect(await ask()).toMatchObject({
    code: EXIT.connection,
    stderr: expect.stringContaining('does not offer "classroom-chats"'),
  });
  expect(requests.every(({ at }) => at.startsWith('GET '))).toBe(true);
});

it.each([
  [404, 'NOT_FOUND', 'not in this library any more'],
  [409, 'RUN_STATE_CONFLICT', 'The course changed'],
  [429, 'ACTIVE_RUN_LIMIT', 'The classroom is busy'],
  [503, 'RUNTIME_UNAVAILABLE', 'Check that a model is set up'],
])('explains a refusal: %i %s', async (status, code, text) => {
  const requests = await runtime({ [START]: refusal(status, code) });
  const refused = await ask();
  expect(refused).toMatchObject({ code: EXIT.refused, stdout: '' });
  expect(refused.stderr).toContain(text);
  expect(refused.stderr).toContain(`(${code})`);
  expect(refused.stderr).not.toContain('Said by the runtime');
  expect(requests).toHaveLength(2);
});

it('asks once and prints nothing twice when the connection is lost', async () => {
  const requests = await runtime({
    [START]: [(res) => void res.destroy(), [202, { ...receipt, duplicate: true }]],
    [EVENTS]: [
      stream([opened, caughtUp(0, 1), turn(3, 'running', [fragment(3, 'One ')])], true),
      stream([caughtUp(3, 3), turn(4, 'generated', [fragment(4, 'two')])]),
    ],
  });
  const { code, stdout } = await ask();
  expect({ code, stdout }).toEqual({ code: EXIT.ok, stdout: 'AI teacher: One two\n' });
  const [first, second, ...more] = requests.filter(({ at }) => at === START);
  expect(more).toEqual([]);
  expect(first!.key).toMatch(/^[0-9a-f-]{36}$/);
  expect(second).toEqual(first);
  expect(requests.filter(({ at }) => at === EVENTS).map(({ query }) => query)).toEqual([
    'afterSeq=0',
    'afterSeq=3',
  ]);
});

it('goes on from the snapshot when old events are gone', async () => {
  const fragments = [fragment(2, 'One '), fragment(5, 'two ')];
  await runtime({
    [EVENTS]: stream([
      turn(2, 'running', [fragment(2, 'One ')]),
      { type: 'resync', reason: 'compacted', from: 2, oldestSeq: 5 },
      turn(5, 'running', [fragment(5, 'two ')]),
      caughtUp(0, 5),
      turn(6, 'generated', [fragment(6, 'three')]),
    ]),
    [SNAPSHOT]: [200, { ...state, seq: 5, status: 'running', position: null, fragments }],
  });
  expect(await ask()).toMatchObject({ code: EXIT.ok, stdout: 'AI teacher: One two three\n' });
});

it.each([
  [turn(3, 'interrupted'), 'The answer was interrupted'],
  [turn(3, 'stopped'), 'stopped by another client'],
  [{ ...opened, seq: 3, turnSeq: 3, controlSeq: 3 }, 'stopped by another client'],
])('says that an answer has no end: %#', async (frame, text) => {
  await runtime({
    [EVENTS]: stream([
      // An older state in the backlog says nothing about now.
      { ...turn(1, 'interrupted'), phase: 'backlog' },
      { ...turn(2, 'running', [fragment(2, 'Half')]), phase: 'backlog' },
      caughtUp(0, 2),
      frame,
    ]),
  });
  const { code, stdout, stderr } = await ask();
  expect({ code, stdout }).toEqual({ code: EXIT.unfinished, stdout: 'AI teacher: Half\n' });
  expect(stderr).toContain(text);
});

it('does not take silence for an answer', async () => {
  await runtime({ [EVENTS]: stream([opened, caughtUp(0, 1), turn(2, 'generated')]) });
  expect(await ask()).toEqual({
    code: EXIT.unfinished,
    stdout: '',
    stderr: 'The classroom gave no answer. Ask again.\n',
  });
});

it('stops the answer on Ctrl-C, at the last text it printed', async () => {
  const running: Answer = stream([
    opened,
    caughtUp(0, 1),
    turn(2, 'running', [fragment(2, 'Half 🍎')], { controlSeq: 2 }),
  ]);
  const requests = await runtime({ [EVENTS]: running });
  const argv = ['class', 'ask', 'c1', 'Why green?'];
  expect(await openmaic(argv, 'Half')).toEqual({
    code: EXIT.interrupted,
    stdout: 'AI teacher: Half 🍎',
    stderr: '\nStopped the answer.\n',
  });
  const { controllerToken } = requests[1]!.body as StartClassroomChatBody;
  expect(requests.at(-1)).toMatchObject({
    at: STOP,
    body: {
      ...{ turnSeq: 1, controlSeq: 2, controllerToken },
      position: { seq: 2, event: 1, offset: 'Half 🍎'.length },
    },
  });

  await runtime({ [EVENTS]: running, [STOP]: refusal(409, 'RUN_STATE_CONFLICT') });
  const refused = await openmaic(argv, 'Half');
  expect(refused.code).toBe(EXIT.interrupted);
  expect(refused.stderr).toContain('could not be stopped, and may go on');
});

it('names no list to look at when it is interrupted before the question was accepted', async () => {
  const interrupt = new AbortController();
  await runtime({ [START]: () => interrupt.abort() });
  let stderr = '';
  const code = await run(['class', 'ask', 'c1', 'Why?'], {
    stdout: { write: () => true },
    stderr: { write: (text) => (stderr += text) },
    env: { OPENMAIC_RUNTIME_CONNECTION_FILE: file },
    signal: interrupt.signal,
  });
  expect(code).toBe(EXIT.interrupted);
  expect(stderr).toBe('Interrupted. A command that was already sent may still take effect.\n');
});

it('prints the receipt, the events and the last state with --json', async () => {
  const frames = [turn(2, 'running', [fragment(2, 'x')]), turn(3, 'generated')];
  const snapshot = { ...state, seq: 3, status: 'generated' };
  await runtime({
    [EVENTS]: stream([opened, caughtUp(0, 1), ...frames]),
    [SNAPSHOT]: [200, snapshot],
  });
  const { code, stdout, stderr } = await ask('--json');
  expect({ code, stderr }).toEqual({ code: EXIT.ok, stderr: '' });
  const lines = stdout
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as object);
  expect(lines).toEqual([receipt, opened, ...frames, { type: 'snapshot', snapshot }]);
});

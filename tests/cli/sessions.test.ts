/**
 * `openmaic sessions` against a scripted runtime: what the agent and the
 * connection do in an order a real one cannot be made to.
 * `cli-smoke.pg.test.ts` runs the commands against a real one.
 */
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EXIT } from '@/cli/errors';
import { run } from '@/cli/run';
import { CONTRACT_VERSION, type SessionSnapshot } from '@/runtime/contract/generated/sdk';

import { closeLoopbackServers, startLoopback } from '../helpers/loopback-servers';

const ID = 's1';
const EVENTS = `GET /v1/sessions/${ID}/events`;
const SNAPSHOT = `GET /v1/sessions/${ID}/snapshot`;

let directory: string;
let file: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-cli-sessions-'));
  file = path.join(directory, 'connection.json');
});

afterEach(async () => {
  await closeLoopbackServers();
  fs.rmSync(directory, { recursive: true, force: true });
});

const openmaic = (...argv: string[]) => runWith(new AbortController(), argv);

/** Aborts, as Ctrl-C does, once stdout holds `until`. */
async function runWith(interrupt: AbortController, argv: string[], until?: string) {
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

type Answer = readonly [status: number, body: unknown] | ((res: ServerResponse) => void);

/**
 * A runtime with these answers, by method and path without its query. Of a
 * list, each request takes the next one, and the last one stays.
 */
async function runtime(answers: Record<string, Answer | Answer[]>, features = ['sessions']) {
  const requests: Array<{ at: string; query: string; body?: unknown }> = [];
  const { origin } = await startLoopback((req, res, bytes) => {
    const [at = '', query = ''] = `${req.method} ${req.url}`.split('?');
    if (at === 'GET /v1/capabilities') {
      const versions = { contractVersion: CONTRACT_VERSION, runtimeVersion: '0.0.0' };
      return json(res, 200, { ...versions, features, principal: {} });
    }
    const before = requests.filter((request) => request.at === at).length;
    const body = bytes.length ? (JSON.parse(bytes.toString()) as unknown) : undefined;
    requests.push({ at, query, body });
    const found = answers[at] ?? refusal(404, 'NOT_FOUND');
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

const refusal = (status: number, code: string, message = 'Said by the runtime'): Answer => [
  status,
  { error: { code, message } },
];

const accepted = (seq: number) => ({
  ...{ idempotencyKey: 'k', duplicate: false, seq },
  resource: { type: 'session', id: ID },
});
const receipt = (seq: number): Answer => [202, accepted(seq)];

const stream =
  (frames: object[], end = false): Answer =>
  (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
    if (end) res.end();
  };

const event = (seq: number, type: string, data: object = {}, phase = 'live') => ({
  ...{ seq, ts: 0, attempt: 1, type, data, phase },
});
const caughtUp = (from: number, seq: number) => ({ type: 'caught_up', from, seq });
const updated = (seq: number, status: string, more: object = {}) =>
  event(seq, 'session_updated', { status, awaitingAnswer: false, deleted: false, ...more });
const says = (seq: number, text: string, type = 'message_update') =>
  event(seq, type, {
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Secret thoughts' },
        { type: 'text', text },
      ],
    },
  });

const session = (fields: Partial<SessionSnapshot> = {}): Answer => [
  200,
  {
    ...{ id: ID, title: null, prompt: 'Teach\nphotosynthesis', status: 'succeeded' },
    ...{ awaitingAnswer: false, courseId: 'c1', cancelRequested: false, queueWait: false },
    createdAt: new Date(2026, 0, 2, 3, 4).getTime(),
    activityAt: new Date(2026, 0, 2, 3, 5).getTime(),
    ...{ seq: 1, ...fields },
  },
];

const QUESTION = {
  question: 'For **which** age?',
  options: [
    { id: 'primary', label: 'Primary\u001b[31m' },
    { id: "it's 12+", label: 'Middle school', recommended: true },
    { id: 'other', label: 'Something else' },
  ],
};

describe('following', () => {
  it('prints each piece of a message once, the steps and the courses', async () => {
    await runtime({
      [EVENTS]: stream([
        event(1, 'user_message', {
          text: 'Teach\nphotosynthesis',
          courseRefs: [{ kind: 'course', stageId: 'c0', title: 'Plants' }],
          materials: [{ materialId: 'm1', originalName: 'leaf.pdf' }],
        }),
        // A message that was sent holds the user's words too, and a prompt repeats them.
        event(2, 'session_start', { prompt: 'Teach photosynthesis' }),
        event(3, 'message_end', {
          message: { role: 'user', content: [{ type: 'text', text: 'x' }] },
        }),
        caughtUp(0, 3),
        says(4, ''),
        says(5, 'Let me '),
        says(6, 'Let me see.\n\nFirst'),
        says(7, 'Let me see.\n\nFirst\u001b]0;x\u0007, a page.\n', 'message_end'),
        event(8, 'tool_execution_start', {
          ...{ toolCallId: 't1', toolName: 'generate_scene', args: { title: 'Light', brief: 'b' } },
        }),
        event(9, 'stage_link', { stageId: 'c1', title: 'Leaves', url: '/classroom/c1' }),
        event(10, 'stage_link', { stageId: 'c1', title: 'Leaves', url: '/classroom/c1' }),
        event(11, 'tool_execution_end', {
          ...{ toolCallId: 't1', toolName: 'generate_scene', isError: true },
          result: { content: [{ type: 'text', text: 'Timed\nout' }] },
        }),
        event(12, 'a_type_of_tomorrow', { text: 'x' }),
        says(13, 'Done.', 'message_end'),
        event(14, 'session_end', { status: 'succeeded' }),
        updated(15, 'succeeded'),
      ]),
      [SNAPSHOT]: [session({ status: 'running', seq: 3 }), session({ seq: 15 })],
    });
    expect(await openmaic('sessions', 'follow', ID)).toEqual({
      code: EXIT.ok,
      stderr: '',
      stdout: [
        '> Teach',
        '> photosynthesis',
        '> (course: Plants)',
        '> (file: leaf.pdf)',
        '',
        'Let me see.',
        '',
        'First]0;x, a page.',
        '',
        '* generate scene: Light',
        '* course c1: Leaves',
        '* generate scene failed: Timed out',
        '',
        'Done.',
        '',
      ].join('\n'),
    });
  });

  it('begins with the prompt when no event has the first message', async () => {
    const answers = {
      [EVENTS]: stream([event(1, 'session_start', { prompt: 'Teach' }), caughtUp(0, 1)]),
      [SNAPSHOT]: session(),
    };
    await runtime(answers);
    expect((await openmaic('sessions', 'follow', ID)).stdout).toBe('> Teach\n');
    // Not when it is left out on purpose.
    expect((await openmaic('sessions', 'follow', ID, '--after', '1')).stdout).toBe('');
  });

  it('goes on across a restart, with a message the agent writes again', async () => {
    const requests = await runtime({
      [EVENTS]: [
        stream([caughtUp(1, 2), says(3, 'One two')], true),
        // The first is the same as before; then it takes another turn.
        stream([caughtUp(3, 3), says(4, 'One'), says(5, 'One two three'), says(6, 'Four')], true),
        stream([caughtUp(6, 6), says(7, 'Four five', 'message_end'), updated(8, 'succeeded')]),
      ],
      [SNAPSHOT]: [
        session({ status: 'running', seq: 2 }),
        session({ status: 'running', seq: 2 }),
        session({ status: 'running', seq: 3 }),
        session({ status: 'running', seq: 6 }),
        session({ seq: 8 }),
      ],
    });
    const { code, stdout, stderr } = await openmaic('sessions', 'follow', ID, '--after', '1');
    expect(code).toBe(EXIT.ok);
    expect(stdout).toBe('One two three\n\nFour five\n');
    // It shares the terminal: what it says begins on a line of its own.
    const again = '\nLost the runtime; connecting again...\nConnected again.\n';
    expect(stderr).toBe(again + again);
    expect(requests.filter(({ at }) => at === EVENTS).map(({ query }) => query)).toEqual([
      'afterSeq=1',
      'afterSeq=3',
      'afterSeq=6',
    ]);
  });

  it('ends at a question, with the commands that answer it', async () => {
    await runtime({
      [EVENTS]: stream([
        event(1, 'user_message', { text: 'Teach' }, 'backlog'),
        event(4, 'tool_execution_start', { toolName: 'ask_user', args: QUESTION }, 'backlog'),
        event(5, 'user_question', { ...QUESTION, details: 'A plan' }, 'backlog'),
        // The newest event may be one that is not sent.
        caughtUp(0, 8),
      ]),
      [SNAPSHOT]: session({ awaitingAnswer: true, seq: 8, question: { seq: 5, ...QUESTION } }),
    });
    expect(await openmaic('sessions', 'follow', ID)).toEqual({
      code: EXIT.question,
      stdout: [
        '> Teach',
        '',
        'A plan',
        '',
        'For **which** age?',
        '  primary   Primary [31m',
        "  it's 12+  Middle school (recommended)",
        '',
      ].join('\n'),
      stderr: [
        'The agent waits for your answer. Answer with:',
        `  openmaic sessions answer s1 --question 5 --option='it'\\''s 12+' --follow`,
        '  openmaic sessions answer s1 --question 5 --text="..." --follow',
        '',
      ].join('\n'),
    });
    // Also when its event is not among those asked for.
    const { code, stdout } = await openmaic('sessions', 'follow', ID, '--after', '5');
    expect(code).toBe(EXIT.question);
    expect(stdout).toContain('For **which** age?\n  primary ');
  });

  it('does not take an older state for the end', async () => {
    await runtime({
      [EVENTS]: stream([
        event(1, 'user_question', QUESTION, 'backlog'),
        { ...updated(2, 'succeeded', { awaitingAnswer: true }), phase: 'backlog' },
        event(3, 'user_message', { text: 'Primary' }, 'backlog'),
        caughtUp(0, 3),
        updated(4, 'running'),
        event(5, 'session_end', {
          status: 'failed',
          error: 'No\ncredit',
          errorCode: 'PROVIDER_QUOTA_EXHAUSTED',
        }),
        updated(6, 'failed'),
      ]),
      [SNAPSHOT]: [
        session({ status: 'queued', seq: 3, queueWait: true }),
        session({ status: 'failed', seq: 6, error: { message: 'No\ncredit' } }),
      ],
    });
    const { code, stdout, stderr } = await openmaic('sessions', 'follow', ID);
    expect(code).toBe(EXIT.unfinished);
    expect(stdout).toMatch(
      /> Primary\n\n\* failed: the quota of the model service is used up \(PROVIDER_QUOTA_EXHAUSTED\)\n  Check the plan.*\n  Details: No credit\n$/,
    );
    expect(stderr).toMatch(/^Every worker is busy.*\nThe agent failed\. Go on with: .* send s1 /);
  });

  it('stops following on Ctrl-C and says how to go on and how to stop', async () => {
    const requests = await runtime({
      [EVENTS]: stream([caughtUp(0, 0), says(7, 'Half a')]),
      [SNAPSHOT]: session({ status: 'running' }),
    });
    const interrupt = new AbortController();
    expect(await runWith(interrupt, ['sessions', 'follow', ID], 'Half a')).toEqual({
      code: EXIT.interrupted,
      stdout: 'Half a',
      stderr: [
        '',
        'Stopped following; the agent goes on.',
        '  Go on from here: openmaic sessions follow s1 --after 7',
        '  Stop the agent:  openmaic sessions stop s1',
        '',
      ].join('\n'),
    });
    expect(requests.every(({ at }) => at.startsWith('GET '))).toBe(true);
  });

  it('ends when the conversation is deleted, or the runtime stays away', async () => {
    await runtime({
      [EVENTS]: stream([caughtUp(0, 1), updated(2, 'cancelled', { deleted: true })], true),
      [SNAPSHOT]: session({ status: 'running' }),
    });
    const deleted = await openmaic('sessions', 'follow', ID);
    expect(deleted).toMatchObject({
      code: EXIT.unfinished,
      stderr: 'The conversation was deleted.\n',
    });

    await runtime({
      [EVENTS]: (res) => {
        stream([caughtUp(0, 1), says(4, 'x')], true);
        res.destroy();
      },
      [SNAPSHOT]: session({ status: 'running' }),
    });
    const lost = await openmaic('sessions', 'follow', ID);
    expect(lost.code).toBe(EXIT.connection);
    expect(lost.stderr).toContain('Go on from here: openmaic sessions follow s1 --after 0');
  });

  it('prints the events and the last state with --json, not each part of a message', async () => {
    await runtime({
      [EVENTS]: stream([
        caughtUp(0, 1),
        says(2, 'a'),
        says(3, 'ab', 'message_end'),
        updated(4, 'succeeded'),
      ]),
      [SNAPSHOT]: [session({ status: 'running' }), session({ seq: 4 })],
    });
    const { code, stdout, stderr } = await openmaic('sessions', 'follow', ID, '--json');
    expect({ code, stderr }).toEqual({ code: EXIT.ok, stderr: '' });
    const lines = stdout
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as object);
    expect(lines).toMatchObject([
      { seq: 3, type: 'message_end' },
      { seq: 4, type: 'session_updated' },
      { type: 'snapshot', snapshot: { id: ID, seq: 4 } },
    ]);
  });
});

describe('commands', () => {
  const locale = expect.any(String);

  it.each([
    [['new', 'Teach'], '', { text: 'Teach', locale }, 's1\n', 'follow s1\n'],
    [
      ['new', 'Teach', '--course', 'c1', '--skill', 'plan'],
      '',
      { text: 'Teach', locale, courseId: 'c1', skill: 'plan' },
      's1\n',
      'follow s1\n',
    ],
    [['send', ID, 'More'], '/s1/send', { text: 'More', locale }, /Sent/, '--after 6\n'],
    [
      ['answer', ID, '--question', '5', '--option', 'a', '--option', 'b'],
      '/s1/answer',
      { questionSeq: 5, source: 'option', optionIds: ['a', 'b'] },
      /Answered/,
      '--after 6\n',
    ],
    [
      ['answer', ID, '--question', '5', '--option', 'a', '--text', 'And more'],
      '/s1/answer',
      { questionSeq: 5, source: 'free_text', optionIds: ['a'], text: 'And more' },
      /Answered/,
      '--after 6\n',
    ],
    [['stop', ID], '/s1/cancel', {}, /Stopping the agent of s1/, ''],
    [['rename', ID, '植物'], '/s1/rename', { title: '植物' }, /植物/, ''],
    [['delete', ID, '--yes'], '/s1/delete', {}, /Deleted the conversation s1/, ''],
  ])('%j', async (argv, suffix, body, printed, hint) => {
    const at = `POST /v1/sessions${suffix}`;
    const requests = await runtime({ [at]: receipt(7) });
    const { code, stdout, stderr } = await openmaic('sessions', ...argv);
    expect(code).toBe(EXIT.ok);
    expect(stdout).toMatch(printed);
    expect(stderr.endsWith(hint)).toBe(true);
    expect(requests).toEqual([{ at, query: '', body }]);
    const asJson = await openmaic('sessions', ...argv, '--json');
    expect(JSON.parse(asJson.stdout)).toEqual(accepted(7));
  });

  it('follows what comes of a message, from the message on', async () => {
    const requests = await runtime({
      [`POST /v1/sessions/${ID}/answer`]: receipt(7),
      [EVENTS]: stream([event(7, 'user_message', { text: 'Primary' }), caughtUp(6, 7)]),
      [SNAPSHOT]: [
        session({ awaitingAnswer: true, question: { seq: 5, ...QUESTION } }),
        session({ seq: 7 }),
      ],
    });
    const result = await openmaic('sessions', 'answer', ID, '--option=primary', '--follow');
    expect(result).toEqual({ code: EXIT.ok, stdout: '> Primary\n', stderr: '' });
    // Without --question, it answers the one that is open now.
    expect(requests[1]!.body).toMatchObject({ questionSeq: 5 });
    expect(requests[2]!.query).toBe('afterSeq=6');
  });

  it('names the course a message is about as the library does', async () => {
    const course = 'GET /v1/courses/c1/snapshot';
    const requests = await runtime({
      [course]: [200, { id: 'c1', name: 'Plants' }],
      [`POST /v1/sessions/${ID}/send`]: receipt(7),
    });
    expect((await openmaic('sessions', 'send', ID, 'Shorter', '--course', 'c1')).code).toBe(0);
    expect(requests[1]!.body).toMatchObject({
      courseRefs: [{ kind: 'course', stageId: 'c1', title: 'Plants' }],
    });
    const { code, stderr } = await openmaic('sessions', 'send', ID, 'x', '--course', 'c2');
    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain('no such course');
  });

  it('lists every page', async () => {
    const [, first] = session({ title: '光合作用' }) as [number, object];
    const [, second] = session({ awaitingAnswer: true }) as [number, object];
    const requests = await runtime({
      'GET /v1/sessions': [
        [200, { sessions: [first], nextCursor: 'n' }],
        [200, { sessions: [{ ...second, id: 'longer' }] }],
      ],
    });
    const { stdout, stderr } = await openmaic('sessions', 'list');
    expect(stdout.split('\n')).toEqual([
      'ID      STATE     LAST ACTIVE       TITLE',
      's1      done      2026-01-02 03:05  光合作用',
      'longer  asks you  2026-01-02 03:05  Teach photosynthesis',
      '',
    ]);
    expect(stderr).toBe('2 conversations\n');
    expect(requests.map(({ query }) => query)).toEqual(['limit=200', 'limit=200&cursor=n']);
    await runtime({ 'GET /v1/sessions': [200, { sessions: [] }] });
    expect((await openmaic('sessions', 'list')).stderr).toContain('no conversations');
    expect((await openmaic('sessions', 'list', '--json')).stdout).toBe('{"sessions":[]}\n');
  });

  it('shows the open question of a conversation', async () => {
    await runtime({
      [SNAPSHOT]: session({ awaitingAnswer: true, question: { seq: 5, ...QUESTION } }),
    });
    const { code, stdout, stderr } = await openmaic('sessions', 'show', ID);
    expect(code).toBe(EXIT.ok);
    expect(stdout).toMatch(/^Teach photosynthesis\nID: +s1\nState: +asks you\n/);
    expect(stdout).toContain('\n\nFor **which** age?\n');
    expect(stderr).toContain('--question 5 --option=');
  });

  it('deletes nothing without --yes', async () => {
    const requests = await runtime({ [SNAPSHOT]: session({ status: 'running' }) });
    const { code, stdout, stderr } = await openmaic('sessions', 'delete', ID);
    expect({ code, stdout }).toEqual({ code: EXIT.usage, stdout: '' });
    expect(stderr).toContain('Teach photosynthesis (working)\n');
    expect(stderr).toContain('openmaic sessions delete s1 --yes\n');
    expect(requests.map(({ at }) => at)).toEqual([SNAPSHOT]);
  });

  it.each([
    [
      ['show', 'x'],
      'GET',
      '/x/snapshot',
      404,
      'NOT_FOUND',
      /no such conversation[^]*sessions list/,
    ],
    [['stop', 'x'], 'POST', '/x/cancel', 409, 'SESSION_NOT_ACTIVE', /nothing to stop/],
    [
      ['answer', 'x', '--question', '5', '--text', 'a'],
      ...([
        'POST',
        '/x/answer',
        409,
        'QUESTION_CLOSED',
        /answered already[^]*sessions show/,
      ] as const),
    ],
    [
      ['new', 'a', '--course', 'x'],
      ...(['POST', '', 404, 'COURSE_NOT_FOUND', /no such course[^]*courses list/] as const),
    ],
    [['new', 'a', '--skill', 'x'], 'POST', '', 400, 'UNKNOWN_SKILL', /Said by the runtime/],
    [['send', 'x', 'a'], 'POST', '/x/send', 402, 'A_CODE_OF_THE_HOST', /Said by the runtime/],
    [
      ['send', 'x', 'a'],
      ...([
        'POST',
        '/x/send',
        500,
        'TURN_CHECK_FAILED',
        /nothing was sent[^]*Send it again/,
      ] as const),
    ],
  ])('%j explains a refusal: %s %s %i %s', async (argv, method, suffix, status, code, text) => {
    await runtime({ [`${method} /v1/sessions${suffix}`]: refusal(status, code) });
    const result = await openmaic('sessions', ...argv);
    expect(result).toMatchObject({ code: EXIT.refused, stdout: '' });
    expect(result.stderr).toMatch(text);
    expect(result.stderr).toContain(`(${code})`);
  });

  it('says that nothing is asked, how long a title may be, and how to turn the agent on', async () => {
    const tooLong = 'The body does not match the contract at /title';
    await runtime({
      [SNAPSHOT]: session(),
      [`POST /v1/sessions/${ID}/rename`]: refusal(400, 'INVALID_REQUEST', tooLong),
    });
    const { code, stderr } = await openmaic('sessions', 'answer', ID, '--text', 'a');
    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain('asks nothing now');
    expect((await openmaic('sessions', 'rename', ID, 't')).stderr).toContain('120 characters');

    await runtime({}, ['generations']);
    const disabled = await openmaic('sessions', 'list');
    expect(disabled.code).toBe(EXIT.connection);
    expect(disabled.stderr).toContain('OPENMAIC_AGENT_RUNTIME_ENABLED=true');
  });

  it.each([
    [['new', ' '], 'The message is empty'],
    [['new', 'two', 'words'], 'put quotes around <message>'],
    [['new', 'a', '--course', ''], '--course takes an id'],
    [['send', ID], '2 arguments, <id> <message>'],
    [['answer', ID], '--option <id>, or --text'],
    [['answer', ID, '--text', ' '], 'The answer is empty'],
    [['answer', ID, '--question', 'x', '--text', 'a'], '--question takes a whole number'],
    [['rename', ID, ''], 'The title is empty'],
  ])('%j is wrong usage', async (argv, message) => {
    const requests = await runtime({});
    const { code, stdout, stderr } = await openmaic('sessions', ...argv);
    expect({ code, stdout }).toEqual({ code: EXIT.usage, stdout: '' });
    expect(stderr).toContain(message);
    expect(requests).toEqual([]);
  });
});

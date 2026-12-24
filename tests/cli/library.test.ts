/**
 * `openmaic courses` and `openmaic folders` against a scripted runtime.
 * `cli-smoke.pg.test.ts` runs them against a real one.
 */
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EXIT } from '@/cli/errors';
import { plain } from '@/cli/output';
import { run } from '@/cli/run';
import { columns, fitted, table } from '@/cli/text-width';
import { CONTRACT_VERSION, type CourseListItem } from '@/runtime/contract/generated/sdk';

import { closeLoopbackServers, startLoopback } from '../helpers/loopback-servers';

const FAMILY = '👨‍👩‍👧‍👦';

let directory: string;
let file: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-cli-library-'));
  file = path.join(directory, 'connection.json');
});

afterEach(async () => {
  await closeLoopbackServers();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function openmaic(...argv: string[]) {
  const written = { stdout: '', stderr: '' };
  const code = await run(argv, {
    stdout: { write: (text) => (written.stdout += text) },
    stderr: { write: (text) => (written.stderr += text) },
    env: { OPENMAIC_RUNTIME_CONNECTION_FILE: file },
    signal: new AbortController().signal,
    timings: { requestTimeoutMs: 2_000, firstDelayMs: 5, maxDelayMs: 20, giveUpAfterMs: 300 },
  });
  return { code, ...written };
}

type Answer = readonly [status: number, body: unknown];

interface Received {
  path: string;
  key?: string;
  body?: unknown;
}

/**
 * A runtime with these answers, by method and path with its query. It takes the
 * first `lost` requests without answering them.
 */
async function runtime(answers: Record<string, Answer>, lost = 0) {
  const requests: Received[] = [];
  const { origin } = await startLoopback((req, res, bytes) => {
    const at = `${req.method} ${req.url}`;
    if (at === 'GET /v1/capabilities') {
      const features = ['generations', 'courses', 'folders'];
      const versions = { contractVersion: CONTRACT_VERSION, runtimeVersion: '0.0.0' };
      return send(res, 200, { ...versions, features, principal: {} });
    }
    const key = req.headers['idempotency-key'] as string | undefined;
    const body = bytes.length ? (JSON.parse(bytes.toString()) as unknown) : undefined;
    requests.push({ path: at, key, body });
    if (requests.length <= lost) return void res.destroy();
    send(res, ...(answers[at] ?? refusal(404, 'NOT_FOUND')));
  });
  const contents = { version: 1, url: origin, token: 'secret', pid: 1, contractVersion: '0' };
  fs.writeFileSync(file, JSON.stringify(contents), { mode: 0o600 });
  return requests;
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const refusal = (status: number, code: string, message = 'Said by the runtime'): Answer => [
  status,
  { error: { code, message } },
];

const receipt = (type: string, id: string): Answer => [
  202,
  { idempotencyKey: 'k', duplicate: false, resource: { type, id }, seq: 1 },
];

const course = (id: string, fields: Partial<CourseListItem> = {}): CourseListItem => ({
  id,
  seq: 1,
  name: `Course ${id}`,
  createdAt: new Date(2026, 0, 2, 3, 4).getTime(),
  updatedAt: new Date(2026, 0, 2, 3, 4).getTime(),
  sceneCount: 3,
  owned: true,
  ...fields,
});

const folder = (id: string, name: string) => ({
  ...{ id, name },
  ...{ seq: 1, order: 0, createdAt: 0, updatedAt: 0 },
});

describe('the width of text', () => {
  it.each([
    ['abc', 3],
    ['光合作用', 8],
    ['ひらがな', 8],
    ['한국어', 6],
    ['한'.normalize('NFD'), 2],
    ['，（）', 6],
    ['é'.normalize('NFD'), 1],
    ['🌱', 2],
    [FAMILY, 2],
    ['👍🏽', 2],
    ['🇨🇳', 2],
    ['❤️', 2],
    ['𠮷', 2],
    ['a\u200bb', 2],
  ])('of %j is %i columns', (text, width) => {
    expect(columns(text)).toBe(width);
  });

  it('is cut between characters', () => {
    expect(fitted('光合作用', 8)).toBe('光合作用');
    expect(fitted('光合作用', 7)).toBe('光合...');
    expect(fitted('光合作用', 6)).toBe('光...');
    expect(fitted(`${FAMILY}${FAMILY}${FAMILY}`, 5)).toBe(`${FAMILY}...`);
  });

  it('aligns columns', () => {
    const rows = [
      ['a', '1', 'x'],
      ['光合🌱', '10', 'y'],
    ];
    expect(table(rows, [1])).toBe('a        1  x\n光合🌱  10  y');
  });

  it('is measured without control characters', () => {
    expect(plain('a\u001b[2J\u009bb\r\nc\u202ed\u200f')).toBe('a [2J b c d');
  });
});

describe('courses list', () => {
  const pages = {
    'GET /v1/courses?limit=500': [
      200,
      {
        courses: [
          course('short', { name: '光合作用\u001b]0;title\u0007', folderId: 'f1' }),
          course('much-longer-id', { name: `Plants ${FAMILY}`, sceneCount: 12 }),
        ],
        nextCursor: 'next page',
      },
    ],
    'GET /v1/courses?limit=500&cursor=next+page': [
      200,
      { courses: [course('host', { owned: false, folderId: undefined, name: '示'.repeat(40) })] },
    ],
    'GET /v1/folders': [200, { folders: [folder('f1', '生物')] }],
  } satisfies Record<string, Answer>;

  it('reads every page and aligns what it prints', async () => {
    await runtime(pages);
    const { code, stdout, stderr } = await openmaic('courses', 'list');
    expect(code).toBe(EXIT.ok);
    expect(stdout.split('\n')).toEqual([
      'ID              PAGES  CHANGED           FOLDER  NAME',
      'short               3  2026-01-02 03:04  生物    光合作用 ]0;title',
      `much-longer-id     12  2026-01-02 03:04  -       Plants ${FAMILY}`,
      `host                3  2026-01-02 03:04  -       ${'示'.repeat(28)}... (read-only)`,
      '',
    ]);
    expect(stderr).toBe('3 courses\n');
  });

  it('prints one CourseList with --json', async () => {
    const requests = await runtime(pages);
    const { code, stdout, stderr } = await openmaic('courses', 'list', '--json');
    expect({ code, stderr }).toEqual({ code: EXIT.ok, stderr: '' });
    expect(stdout.match(/\n/g)).toHaveLength(1);
    const list = JSON.parse(stdout) as { courses: CourseListItem[] };
    expect(Object.keys(list)).toEqual(['courses']);
    expect(list.courses.map(({ id }) => id)).toEqual(['short', 'much-longer-id', 'host']);
    // As the runtime has it: only the text for people is cleaned.
    expect(list.courses[0]!.name).toContain('\u001b');
    expect(requests).toHaveLength(2);
  });

  it('says that a library is empty, on stderr', async () => {
    await runtime({
      'GET /v1/courses?limit=500': [200, { courses: [] }],
      'GET /v1/folders': [200, { folders: [] }],
    });
    for (const command of ['courses', 'folders']) {
      expect(await openmaic(command, 'list')).toEqual({
        code: EXIT.ok,
        stdout: '',
        stderr: expect.stringContaining(`has no ${command}`),
      });
      const { stdout } = await openmaic(command, 'list', '--json');
      expect(JSON.parse(stdout)).toEqual({ [command]: [] });
    }
  });
});

it('shows a course with its pages', async () => {
  const scenes = Array.from({ length: 10 }, (_, index) => ({
    id: index === 1 ? 's1\nproject' : `s${index}`,
    order: index,
    seq: 1,
    title: `Page\n${index + 1}`,
    type: index === 1 ? 'pbl' : 'slide',
  }));
  await runtime({
    'GET /v1/courses/c1/snapshot': [
      200,
      {
        ...course('c1', { folderId: 'f1', description: 'Two\nlines', sceneCount: 10 }),
        ...{ generationComplete: true, scenes },
      },
    ],
    'GET /v1/folders': [200, { folders: [folder('f1', '生物')] }],
  });
  const { code, stdout } = await openmaic('courses', 'show', 'c1');
  expect(code).toBe(EXIT.ok);
  const lines = stdout.split('\n');
  expect(lines.slice(0, 7)).toEqual([
    'Course c1',
    'ID:          c1',
    'Description: Two lines',
    'Folder:      生物',
    'Created:     2026-01-02 03:04',
    'Changed:     2026-01-02 03:04',
    'Pages:       10',
  ]);
  expect(lines[7]).toBe('   1.  Page 1 (slide)');
  expect(lines[8]).toBe('   2.  Page 2 (pbl)  scene: s1 project');
  expect(lines[16]).toBe('  10.  Page 10 (slide)');
});

describe('commands', () => {
  it.each([
    [['courses', 'create', '植物'], '', { name: '植物' }, 'new\n'],
    [['courses', 'rename', 'c1', 'New name'], '/c1/rename', { name: 'New name' }, /New name/],
    [['courses', 'move', 'c1', '--folder', 'f1'], '/c1/move', { folderId: 'f1' }, /folder f1/],
    [['courses', 'move', 'c1', '--no-folder'], '/c1/move', { folderId: null }, /in no folder/],
    [['courses', 'delete', 'c1', '--yes'], '/c1/delete', {}, /Deleted the course c1/],
    [['folders', 'create', '生物'], '', { name: '生物' }, 'new\n'],
    [['folders', 'rename', 'f1', 'New name'], '/f1/rename', { name: 'New name' }, /New name/],
    [['folders', 'delete', 'f1'], '/f1/delete', {}, /No course was deleted/],
    [['courses', 'delete', '--yes', '--', '-c1'], '/-c1/delete', {}, /Deleted .* -c1/],
  ])('%j: one key for every attempt', async (argv, suffix, body, text) => {
    const at = `POST /v1/${argv[0]}${suffix}`;
    const accepted = receipt(argv[0]!.slice(0, -1), 'new');
    const requests = await runtime({ [at]: accepted }, 2);
    const { code, stdout, stderr } = await openmaic(...argv);
    expect({ code, stderr }).toEqual({
      code: EXIT.ok,
      stderr: 'Lost the runtime; connecting again...\nConnected again.\n',
    });
    expect(stdout).toMatch(text);
    expect(requests.map((request) => [request.path, request.body])).toEqual(
      Array.from({ length: 3 }, () => [at, body]),
    );
    expect(requests[0]!.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(requests.map(({ key }) => key)).size).toBe(1);

    const [first, ...others] = argv;
    const printed = await openmaic(first!, '--json', ...others);
    expect(JSON.parse(printed.stdout)).toEqual(accepted[1]);
    expect(requests[3]!.key).not.toBe(requests[0]!.key);
  });

  it.each([[[]], [['--json']]])('delete nothing without --yes %j', async (options) => {
    const snapshot = { ...course('-c1', { name: '植物\u0007' }), generationComplete: true };
    const requests = await runtime({
      'GET /v1/courses/-c1/snapshot': [200, { ...snapshot, scenes: [] }],
    });
    const { code, stdout, stderr } = await openmaic('courses', 'delete', ...options, '--', '-c1');
    expect({ code, stdout }).toEqual({ code: EXIT.usage, stdout: '' });
    expect(stderr).toContain('植物 (3 pages)\n');
    expect(stderr).toContain('openmaic courses delete --yes -- -c1\n');
    expect(requests.map((request) => request.path)).toEqual(['GET /v1/courses/-c1/snapshot']);
  });

  it('does not offer to delete a course that is only listed', async () => {
    const snapshot = { ...course('c1', { owned: false }), generationComplete: true, scenes: [] };
    await runtime({ 'GET /v1/courses/c1/snapshot': [200, snapshot] });
    const { code, stderr } = await openmaic('courses', 'delete', 'c1');
    expect(code).toBe(EXIT.refused);
    expect(stderr).not.toContain('--yes');
  });

  it.each([
    [
      ['courses', 'show', 'x'],
      'GET',
      '/x/snapshot',
      404,
      'NOT_FOUND',
      /no such course[^]*courses list/,
    ],
    [
      ['courses', 'rename', 'x', 'n'],
      'POST',
      '/x/rename',
      409,
      'COURSE_GENERATING',
      /still being generated[^]*runs list/,
    ],
    [
      ['courses', 'move', 'x', '--folder', 'f'],
      'POST',
      '/x/move',
      404,
      'FOLDER_NOT_FOUND',
      /no such folder[^]*folders list/,
    ],
    [
      ['folders', 'create', 'n'],
      'POST',
      '',
      409,
      'FOLDER_NAME_DUPLICATE',
      /already a folder[^]*another name/,
    ],
    [['folders', 'create', 'n'], 'POST', '', 409, 'FOLDER_LIMIT_REACHED', /folders delete/],
    [
      ['folders', 'rename', 'x', 'n'],
      'POST',
      '/x/rename',
      404,
      'NOT_FOUND',
      /no such folder[^]*folders list/,
    ],
    [['folders', 'delete', 'x'], 'POST', '/x/delete', 503, 'OWNER_BUSY', /Try again/],
    [['courses', 'create', 'n'], 'POST', '', 403, 'CREATE_REFUSED', /Said by the runtime/],
  ])(
    '%j explains a refusal, once: %s %s %i %s',
    async (argv, method, suffix, status, code, text) => {
      const requests = await runtime({
        [`${method} /v1/${argv[0]}${suffix}`]: refusal(status, code),
      });
      const result = await openmaic(...argv);
      expect(result).toMatchObject({ code: EXIT.refused, stdout: '' });
      expect(result.stderr).toMatch(text);
      expect(result.stderr).toContain(`(${code})`);
      expect(requests).toHaveLength(1);
    },
  );

  it('says how long a name may be', async () => {
    const invalid = refusal(
      400,
      'INVALID_REQUEST',
      'The body does not match the contract at /name',
    );
    await runtime({ 'POST /v1/courses': invalid, 'POST /v1/folders': invalid });
    expect((await openmaic('courses', 'create', 'n')).stderr).toContain('120 characters');
    expect((await openmaic('folders', 'create', 'n')).stderr).toContain('40 columns');
  });

  it.each([
    [['courses'], 'Unknown command'],
    [['courses', 'show'], 'one argument, <id>'],
    [['courses', 'create', ' '], 'The name is empty'],
    [['courses', 'rename', 'c1'], '2 arguments, <id> <name>\n'],
    [['courses', 'rename', 'c1', 'two', 'words'], 'put quotes around <name>'],
    [['courses', 'move', 'c1'], '--no-folder'],
    [['courses', 'move', 'c1', '--folder', 'f1', '--no-folder'], '--no-folder'],
    [['courses', 'move', 'c1', '--folder', ''], '--folder takes the id'],
    [['folders', 'create', ''], 'The name is empty'],
    [['folders', 'list', 'x'], 'Unexpected argument'],
  ])('%j is wrong usage', async (argv, message) => {
    const requests = await runtime({});
    const { code, stdout, stderr } = await openmaic(...argv);
    expect({ code, stdout }).toEqual({ code: EXIT.usage, stdout: '' });
    expect(stderr).toContain(message);
    expect(requests).toEqual([]);
  });

  it('says how to start a runtime when none is running', async () => {
    const { code, stderr } = await openmaic('courses', 'list');
    expect(code).toBe(EXIT.connection);
    expect(stderr).toContain('openmaic serve');
  });
});

/**
 * `openmaic materials`, and `--file` and `--material` of other commands,
 * against a scripted runtime. `cli-smoke.pg.test.ts` runs them against a real one.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { EXIT } from '@/cli/errors';
import { run } from '@/cli/run';
import { CONTRACT_VERSION } from '@/runtime/contract/generated/sdk';

import { closeLoopbackServers, startLoopback } from '../helpers/loopback-servers';

let directory: string;
let file: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-cli-materials-'));
  file = path.join(directory, '第 1 课.pdf');
  fs.writeFileSync(file, '0123456789');
});

afterEach(async () => {
  await closeLoopbackServers();
  fs.rmSync(directory, { recursive: true, force: true });
});

const connectionFile = () => path.join(directory, 'connection.json');

async function openmaic(argv: string[], signal = new AbortController().signal) {
  const written = { stdout: '', stderr: '' };
  const code = await run(argv, {
    stdout: { write: (text) => (written.stdout += text) },
    stderr: { write: (text) => (written.stderr += text) },
    env: { OPENMAIC_RUNTIME_CONNECTION_FILE: connectionFile() },
    signal,
    timings: { requestTimeoutMs: 2_000, firstDelayMs: 5, maxDelayMs: 20, giveUpAfterMs: 300 },
  });
  return { code, ...written };
}

const material = (id: string, fields = {}) => ({
  ...{ id, seq: 1, name: `Material ${id}`, originalName: 'a.pdf', mimeType: 'application/pdf' },
  ...{ bytes: 1536, folderId: null, createdAt: new Date(2026, 0, 2, 3, 4).getTime() },
  ...{ processing: 'done', images: [], ...fields },
});

const refusal = (status: number, code: string) =>
  [status, { error: { code, message: 'Said by the runtime' } }] as const;

/**
 * A runtime that takes uploads in parts of 4 bytes and accepts every command,
 * but for `answers`, by method and path. `onRequest` answers false to cut the
 * connection.
 */
async function runtime(
  answers: Record<string, readonly [status: number, body: unknown]> = {},
  onRequest: (at: string) => boolean = () => true,
) {
  const requests: { at: string; body: string }[] = [];
  let uploads = 0;
  const { origin } = await startLoopback((req, res, bytes) => {
    const at = `${req.method} ${req.url}`;
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (at === 'GET /v1/capabilities') {
      const features = ['generations', 'sessions', 'materials'];
      const versions = { contractVersion: CONTRACT_VERSION, runtimeVersion: '0.0.0' };
      return answer(200, { ...versions, features, principal: {} });
    }
    requests.push({ at, body: bytes.toString() });
    if (!onRequest(at)) return void res.destroy();
    if (answers[at]) return answer(...answers[at]);
    if (req.method === 'PUT') return answer(200, {});
    if (req.method === 'GET') {
      const upload = { partBytes: 4, expiresAt: 0, parts: [] };
      return answer(200, material('m1', { upload }));
    }
    const id =
      req.url === '/v1/materials' ? `m${(uploads += 1)}` : (req.url!.split('/')[3] ?? 'new');
    answer(202, { idempotencyKey: 'k', duplicate: false, resource: { type: 'x', id }, seq: 1 });
  });
  const contents = { version: 1, url: origin, token: 'secret', pid: 1, contractVersion: '0' };
  fs.writeFileSync(connectionFile(), JSON.stringify(contents), { mode: 0o600 });
  return requests;
}

const HINT = 'The upload is not complete. Give it up with: openmaic materials delete m1 --yes\n';

it('uploads a file in parts and sends one again when the runtime was lost', async () => {
  let lost = false;
  const requests = await runtime({}, (at) => {
    if (!at.endsWith('/parts/2') || lost) return true;
    lost = true;
    return false;
  });
  const { code, stderr } = await openmaic(['materials', 'upload', file]);
  expect(code).toBe(EXIT.ok);
  expect(JSON.parse(requests[0]!.body)).toEqual({ name: '第 1 课.pdf', bytes: 10 });
  expect(requests.slice(2)).toEqual([
    { at: 'PUT /v1/materials/m1/parts/1', body: '0123' },
    { at: 'PUT /v1/materials/m1/parts/2', body: '4567' },
    { at: 'PUT /v1/materials/m1/parts/2', body: '4567' },
    { at: 'PUT /v1/materials/m1/parts/3', body: '89' },
    { at: 'POST /v1/materials/m1/complete', body: '{}' },
  ]);
  expect(stderr).toContain('Uploading 第 1 课.pdf as m1\nSent part 1 of 3\n');
  expect(stderr).not.toContain('Give it up');
});

it('says how to give up an upload that failed or was interrupted', async () => {
  await runtime({ 'POST /v1/materials/m1/complete': refusal(409, 'CONTENT_MISMATCH') });
  const failed = await openmaic(['materials', 'upload', file]);
  expect(failed).toMatchObject({ code: EXIT.refused, stdout: '' });
  expect(failed.stderr).toContain(`${HINT}Error: The runtime refused this (CONTENT_MISMATCH)`);

  const interrupted = new AbortController();
  await runtime({}, (at) => {
    if (at.endsWith('/parts/2')) interrupted.abort();
    return true;
  });
  const stopped = await openmaic(['materials', 'upload', file], interrupted.signal);
  expect(stopped).toMatchObject({ code: EXIT.interrupted, stdout: '' });
  expect(stopped.stderr).toContain(`${HINT}Interrupted.`);
});

it.each([
  ['generate', ['generate', 'Teach it'], '/v1/generations'],
  ['sessions new', ['sessions', 'new', 'Explain it'], '/v1/sessions'],
  ['sessions send', ['sessions', 'send', 's1', 'Explain it'], '/v1/sessions/s1/send'],
])('%s names library materials and uploads files', async (_, command, url) => {
  const requests = await runtime({ 'GET /v1/materials/old/snapshot': [200, material('old')] });
  const options = ['--file', file, '--material', 'old', '--file', file];
  expect((await openmaic([...command, ...options])).code).toBe(EXIT.ok);
  const last = requests.at(-1)!;
  expect(last.at).toBe(`POST ${url}`);
  expect(JSON.parse(last.body)).toMatchObject({ materialIds: ['old', 'm1', 'm2'] });
});

it.each([
  [429, 'PLAN_LIMIT', '(PLAN_LIMIT)\nDetails: Said by the runtime'],
  [500, 'UPLOAD_CHECK_FAILED', 'Upload it again'],
])('explains an upload the host did not let through: %i %s', async (status, code, text) => {
  const requests = await runtime({ 'POST /v1/materials': refusal(status, code) });
  const refused = await openmaic(['materials', 'upload', file]);
  expect(refused).toMatchObject({ code: EXIT.refused, stdout: '' });
  expect(refused.stderr).toContain(text);
  expect(requests).toHaveLength(1);
});

it('registers every file before it sends the content of one', async () => {
  const requests = await runtime();
  await openmaic(['generate', 'Teach it', '--file', file, '--file', file]);
  const sent = requests.map(({ at }) => at).filter((at) => !at.startsWith('GET'));
  expect(sent.slice(0, 3)).toEqual([
    'POST /v1/materials',
    'POST /v1/materials',
    'PUT /v1/materials/m1/parts/1',
  ]);
});

/** Answers `at` with a refusal from its `nth` time on. */
async function refusing(at: string, nth: number, status: number, code: string) {
  let times = 0;
  const answers: Record<string, ReturnType<typeof refusal>> = {};
  return runtime(answers, (asked) => {
    if (asked === at && (times += 1) === nth) answers[at] = refusal(status, code);
    return true;
  });
}

it.each([
  ['its type', 'POST /v1/materials', 3, 'UNSUPPORTED_TYPE', false],
  ['its content', 'POST /v1/materials/m2/complete', 1, 'CONTENT_MISMATCH', true],
] as const)('keeps no file when one is refused for %s', async (_, at, nth, reason, uploads) => {
  const requests = await refusing(at, nth, 409, reason);
  const refused = path.join(directory, '拒绝 2.pdf');
  fs.copyFileSync(file, refused);
  const files = (uploads ? [file, refused, file] : [file, file, refused]).flatMap((name) => [
    '--file',
    name,
  ]);
  const { code, stdout, stderr } = await openmaic(['generate', 'Teach it', ...files]);
  expect({ code, stdout }).toEqual({ code: EXIT.refused, stdout: '' });
  expect(stderr).toContain('拒绝 2.pdf:');
  expect(stderr).toContain(reason);
  expect(stderr).not.toContain('Give it up');
  const sent = requests.map((request) => request.at);
  expect(sent.some((asked) => asked.startsWith('PUT'))).toBe(uploads);
  expect(sent.filter((asked) => asked.endsWith('/delete'))).toEqual(
    (uploads ? ['m1', 'm2', 'm3'] : ['m1', 'm2']).map((id) => `POST /v1/materials/${id}/delete`),
  );
  expect(sent).not.toContain('POST /v1/generations');
});

it.each([
  [429, 'PLAN_LIMIT'],
  [500, 'UPLOAD_CHECK_FAILED'],
])('keeps no file when the host does not let one through: %i %s', async (status, reason) => {
  const requests = await refusing('POST /v1/materials', 2, status, reason);
  const files = [file, file, file].flatMap((name) => ['--file', name]);
  const { code, stderr } = await openmaic(['generate', 'Teach it', ...files]);
  expect(code).toBe(EXIT.refused);
  expect(stderr).toContain(reason);
  expect(requests.map(({ at }) => at)).toEqual([
    'POST /v1/materials',
    'POST /v1/materials',
    'POST /v1/materials/m1/delete',
  ]);
});

it('says how to give up the files that are not complete when it is interrupted', async () => {
  const interrupted = new AbortController();
  await runtime({}, (at) => {
    if (at === 'PUT /v1/materials/m2/parts/1') interrupted.abort();
    return true;
  });
  const files = [file, file, file].flatMap((name) => ['--file', name]);
  const stopped = await openmaic(['generate', 'Teach it', ...files], interrupted.signal);
  expect(stopped).toMatchObject({ code: EXIT.interrupted, stdout: '' });
  expect(stopped.stderr.match(/materials delete m\d/g)).toEqual([
    'materials delete m2',
    'materials delete m3',
  ]);
});

it('sends nothing when one of the files cannot be uploaded', async () => {
  const requests = await runtime();
  const empty = path.join(directory, 'empty.pdf');
  fs.writeFileSync(empty, '');
  for (const [bad, problem] of [
    [path.join(directory, 'missing.pdf'), 'ENOENT'],
    [directory, 'not a file'],
    [empty, 'empty'],
  ] as const) {
    const refused = await openmaic(['generate', 'Teach it', '--file', file, '--file', bad]);
    expect(refused).toMatchObject({ code: EXIT.usage, stdout: '' });
    expect(refused.stderr).toContain(problem);
  }
  expect(requests).toEqual([]);
});

it('sends nothing when the files of a course are too large together', async () => {
  const requests = await runtime();
  const large = path.join(directory, 'large.pdf');
  fs.writeFileSync(large, '');
  fs.truncateSync(large, 80 * 1024 ** 2);
  const refused = await openmaic(['generate', 'Teach it', '--file', large, '--file', large]);
  expect(refused).toMatchObject({ code: EXIT.usage, stdout: '' });
  expect(refused.stderr).toContain('at most 150.0 MB');
  expect(requests).toEqual([]);
});

it.each([
  ['too large', [200, material('m1', { bytes: 150 * 1024 ** 2 })], EXIT.usage, 'at most 150.0 MB'],
  [
    'not complete',
    [200, material('m1', { upload: { partBytes: 4, receivedParts: [] } })],
    EXIT.usage,
    'not complete',
  ],
  ['not there', refusal(404, 'NOT_FOUND'), EXIT.refused, 'material'],
] as const)('uploads no file beside a material that is %s', async (_, answer, code, problem) => {
  const at = 'GET /v1/materials/m1/snapshot';
  const requests = await runtime({ [at]: answer });
  const refused = await openmaic(['generate', 'Teach it', '--material', 'm1', '--file', file]);
  expect(refused).toMatchObject({ code, stdout: '' });
  expect(refused.stderr).toContain(problem);
  expect(requests.map((request) => request.at)).toEqual([at]);
});

it.each([
  ['generate', ['generate', 'Teach it'], 5],
  ['sessions new', ['sessions', 'new', 'Explain it'], 20],
  ['sessions send', ['sessions', 'send', 's1', 'Explain it'], 20],
])('%s sends nothing when it is given too many materials', async (_, command, most) => {
  const requests = await runtime();
  const materials = Array.from({ length: most }, (_, index) => ['--material', `m${index}`]).flat();
  const refused = await openmaic([...command, ...materials, '--file', file]);
  expect(refused).toMatchObject({ code: EXIT.usage, stdout: '' });
  expect(refused.stderr).toContain(`at most ${most}`);
  expect(requests).toEqual([]);
});

it('lists every page and shows one material', async () => {
  const limits = { usedCount: 2 };
  const failure = { message: 'The file is protected' };
  await runtime({
    'GET /v1/materials?limit=100': [200, { materials: [material('a')], limits, nextCursor: 'n' }],
    'GET /v1/materials?limit=100&cursor=n': [
      200,
      { materials: [material('b', { processing: 'failed', bytes: 5 * 1024 ** 2 })], limits },
    ],
    'GET /v1/materials/b/snapshot': [200, material('b', { processing: 'failed', failure })],
  });
  const list = await openmaic(['materials', 'list']);
  expect(list).toEqual({
    code: EXIT.ok,
    stdout:
      'ID    SIZE  ADDED             STATE   NAME\n' +
      'a     2 KB  2026-01-02 03:04  ready   Material a\n' +
      'b   5.0 MB  2026-01-02 03:04  failed  Material b\n',
    stderr: '2 materials\n',
  });
  const json = JSON.parse((await openmaic(['materials', 'list', '--json'])).stdout);
  expect(json).toMatchObject({ materials: [{ id: 'a' }, { id: 'b' }], limits });
  expect(json).not.toHaveProperty('nextCursor');
  const { stdout } = await openmaic(['materials', 'show', 'b']);
  expect(stdout).toContain('State:   failed\nProblem: The file is protected\n');
});

it('says that a material is unknown, whichever command names it', async () => {
  await runtime({
    'GET /v1/materials/x/snapshot': refusal(404, 'NOT_FOUND'),
    'POST /v1/sessions': refusal(404, 'MATERIAL_NOT_FOUND'),
  });
  for (const command of [
    ['materials', 'show', 'x'],
    ['sessions', 'new', 'Explain it', '--material', 'x'],
  ]) {
    const { code, stderr } = await openmaic(command);
    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain('There is no such material in this library');
  }
});

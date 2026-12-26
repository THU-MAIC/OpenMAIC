/**
 * `openmaic export` against a scripted runtime. `cli-smoke.pg.test.ts` runs it
 * against a real one.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { EXIT } from '@/cli/errors';
import { run } from '@/cli/run';
import { CONTRACT_VERSION } from '@/runtime/contract/generated/sdk';

import { closeLoopbackServers, startLoopback } from '../helpers/loopback-servers';

let directory: string;
let file: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-cli-exports-'));
  file = path.join(directory, 'Leçon 1.maic.zip');
});

afterEach(async () => {
  await closeLoopbackServers();
  fs.rmSync(directory, { recursive: true, force: true });
});

const connectionFile = () => path.join(directory, 'connection.json');

async function openmaic(...argv: string[]) {
  const written = { stdout: '', stderr: '' };
  const code = await run(argv, {
    stdout: { write: (text) => (written.stdout += text) },
    stderr: { write: (text) => (written.stderr += text) },
    env: { OPENMAIC_RUNTIME_CONNECTION_FILE: connectionFile() },
    signal: new AbortController().signal,
    timings: { requestTimeoutMs: 2_000, firstDelayMs: 5, maxDelayMs: 20, giveUpAfterMs: 300 },
  });
  return { code, ...written };
}

const CONTENT = Buffer.from('the whole course');
const JOB = {
  ...{ id: 'e1', seq: 1, courseId: 'c1', format: 'course-package', name: 'Tides.maic.zip' },
  ...{ status: 'succeeded', progress: 1, bytes: CONTENT.byteLength, createdAt: 0 },
  notices: { missingMedia: 0, unavailableHosts: [] as string[] },
};

interface Script {
  job?: object;
  refusal?: readonly [status: number, code: string];
  /** How often the connection breaks in the middle of the file. */
  broken?: number;
}

async function runtime({ job = {}, refusal, broken = 0 }: Script = {}) {
  const requests: string[] = [];
  let downloads = 0;
  const { origin } = await startLoopback((req, res, bytes) => {
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/v1/capabilities') {
      const versions = { contractVersion: CONTRACT_VERSION, runtimeVersion: '0.0.0' };
      return answer(200, { ...versions, features: ['exports'], principal: {} });
    }
    requests.push(`${req.method} ${req.url} ${bytes.toString()}`.trim());
    if (req.method === 'POST') {
      if (refusal) {
        const [status, code] = refusal;
        return answer(status, { error: { code, message: 'Said by the runtime' } });
      }
      const resource = { type: 'export', id: 'e1' };
      return answer(202, { idempotencyKey: 'k', duplicate: false, resource, seq: 1 });
    }
    if (req.url!.endsWith('/snapshot')) return answer(200, { ...JOB, ...job });
    res.writeHead(200, { 'content-length': CONTENT.byteLength });
    if ((downloads += 1) > broken) return void res.end(CONTENT);
    res.write(CONTENT.subarray(0, 5), () => setTimeout(() => res.destroy(), 20));
  });
  const contents = { version: 1, url: origin, token: 'secret', pid: 1, contractVersion: '0' };
  fs.writeFileSync(connectionFile(), JSON.stringify(contents), { mode: 0o600 });
  return requests;
}

it('has the course exported and saves the file', async () => {
  const requests = await runtime();
  const { code, stdout, stderr } = await openmaic('export', 'c1', '-o', file);
  expect({ code, stdout }).toEqual({ code: EXIT.ok, stdout: `Saved the course as ${file}\n` });
  expect(stderr).toBe('Exporting the course...\n');
  expect(fs.readFileSync(file).equals(CONTENT)).toBe(true);
  expect(requests).toEqual([
    'POST /v1/courses/c1/exports {"format":"course-package"}',
    'GET /v1/exports/e1/snapshot',
    'GET /v1/exports/e1/content',
  ]);
});

it('says what the file lacks', async () => {
  const notices = { missingMedia: 2, unavailableHosts: ['cdn.example'] };
  await runtime({ job: { notices } });
  const { stderr } = await openmaic('export', 'c1', '-o', file);
  expect(stderr).toContain('2 image, audio or video files could not be included.');
  expect(stderr).toContain('still need the network for: cdn.example');
  fs.rmSync(file);
  const { stdout } = await openmaic('export', 'c1', '-o', file, '--json');
  expect(JSON.parse(stdout)).toEqual({ id: 'e1', file, bytes: CONTENT.byteLength, notices });
});

it('asks for nothing when the file is there or the format is unknown', async () => {
  const requests = await runtime();
  fs.writeFileSync(file, 'mine');
  const taken = await openmaic('export', 'c1', '-o', file);
  expect(taken.code).toBe(EXIT.usage);
  expect(taken.stderr).toContain('There is already a file with this name');
  expect(fs.readFileSync(file, 'utf8')).toBe('mine');
  const unknown = await openmaic('export', 'c1', '--format', 'docx');
  expect(unknown.code).toBe(EXIT.usage);
  expect(unknown.stderr).toContain('--format is one of course-package');
  expect(requests).toEqual([]);
});

it.each([
  [404, 'NOT_FOUND', 'There is no such course in this library (NOT_FOUND)'],
  [429, 'ACTIVE_EXPORT_LIMIT', 'Another course of this library is still being exported'],
])('explains an export that cannot start: %i %s', async (status, code, text) => {
  await runtime({ refusal: [status, code] });
  const refused = await openmaic('export', 'c1', '-o', file);
  expect(refused).toMatchObject({ code: EXIT.refused, stdout: '' });
  expect(refused.stderr).toContain(text);
});

it.each([
  ['EXPORT_TOO_LARGE', 'The course is too large to export (EXPORT_TOO_LARGE)'],
  ['SOMETHING_NEW', 'The course could not be exported (SOMETHING_NEW)'],
])('explains an export that failed: %s', async (errorCode, text) => {
  await runtime({ job: { status: 'failed', errorCode } });
  const failed = await openmaic('export', 'c1', '-o', file);
  expect(failed).toMatchObject({ code: EXIT.unfinished, stdout: '' });
  expect(failed.stderr).toContain(text);
  expect(fs.existsSync(file)).toBe(false);
});

it('saves the whole file when a write takes only a part of it', async () => {
  await runtime();
  const handle = await fs.promises.open(connectionFile());
  const prototype = Object.getPrototypeOf(handle) as typeof handle;
  await handle.close();
  const write = prototype.write as (...args: unknown[]) => Promise<{ bytesWritten: number }>;
  const short = vi.spyOn(prototype, 'write').mockImplementation(function (
    this: typeof handle,
    bytes: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ) {
    return write.call(this, bytes, offset, Math.min(length, 5), position);
  } as never);
  try {
    expect((await openmaic('export', 'c1', '-o', file)).code).toBe(EXIT.ok);
  } finally {
    short.mockRestore();
  }
  expect(fs.readFileSync(file).equals(CONTENT)).toBe(true);
});

it('starts a broken download again, and leaves no half file', async () => {
  await runtime({ broken: 2 });
  expect((await openmaic('export', 'c1', '-o', file)).code).toBe(EXIT.ok);
  expect(fs.readFileSync(file).equals(CONTENT)).toBe(true);
  fs.rmSync(file);

  await runtime({ broken: 3 });
  const broken = await openmaic('export', 'c1', '-o', file);
  expect(broken).toMatchObject({ code: EXIT.connection, stdout: '' });
  expect(fs.existsSync(file)).toBe(false);
});

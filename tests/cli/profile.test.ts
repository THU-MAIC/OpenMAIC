/**
 * `openmaic profile` against a scripted runtime. `cli-smoke.pg.test.ts` runs
 * it against a real one.
 */
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { EXIT } from '@/cli/errors';
import { run } from '@/cli/run';
import { CONTRACT_VERSION } from '@/runtime/contract/generated/sdk';

import { closeLoopbackServers, startLoopback } from '../helpers/loopback-servers';

const READ = 'GET /v1/profile';
const UPDATE = 'POST /v1/profile/update';
const PROFILE = { seq: 4, nickname: 'Ada', avatar: 'data:image/jpeg;base64,AAAA', bio: '' };
const RECEIPT = {
  idempotencyKey: 'k',
  duplicate: false,
  resource: { type: 'profile', id: 'profile' },
  seq: 5,
};

let directory: string;
let file: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-cli-profile-'));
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

const refusal = (status: number, code: string, message = 'Said by the runtime'): Answer => [
  status,
  { error: { code, message } },
];

/** A runtime with these answers. It takes the first update without answering when `lost`. */
async function runtime(answers: Record<string, Answer>, lost = false) {
  const updates: { key?: string; body: unknown }[] = [];
  const send = (res: ServerResponse, [status, body]: Answer) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const { origin } = await startLoopback((req, res, bytes) => {
    const at = `${req.method} ${req.url}`;
    if (at === 'GET /v1/capabilities') {
      const versions = { contractVersion: CONTRACT_VERSION, runtimeVersion: '0.0.0' };
      return send(res, [200, { ...versions, features: ['profile'], principal: {} }]);
    }
    if (at === UPDATE) {
      const key = req.headers['idempotency-key'] as string;
      updates.push({ key, body: JSON.parse(bytes.toString()) });
      if (lost && updates.length === 1) return void res.destroy();
    }
    send(res, answers[at] ?? refusal(404, 'NOT_FOUND'));
  });
  const contents = { version: 1, url: origin, token: 'secret', pid: 1, contractVersion: '0' };
  fs.writeFileSync(file, JSON.stringify(contents), { mode: 0o600 });
  return updates;
}

it('shows the profile, without the picture', async () => {
  await runtime({ [READ]: [200, PROFILE] });
  const { code, stdout } = await openmaic('profile', 'show');
  expect(code).toBe(EXIT.ok);
  expect(stdout).toBe('Nickname: Ada\nBio:      -\nAvatar:   chosen in the web app\n');
  const json = await openmaic('profile', 'show', '--json');
  expect(JSON.parse(json.stdout)).toEqual(PROFILE);
});

it('changes only what is named, once', async () => {
  const updates = await runtime({ [READ]: [200, PROFILE], [UPDATE]: [202, RECEIPT] }, true);
  const { code, stdout } = await openmaic('profile', 'set', '--bio', 'Grade 8', '--json');
  expect(code).toBe(EXIT.ok);
  expect(JSON.parse(stdout)).toEqual(RECEIPT);
  expect(updates).toHaveLength(2);
  expect(updates[0]).toEqual({ key: expect.any(String), body: { expectedSeq: 4, bio: 'Grade 8' } });
  expect(updates[1]).toEqual(updates[0]);
});

it('removes a value', async () => {
  const updates = await runtime({ [READ]: [200, PROFILE], [UPDATE]: [202, RECEIPT] });
  expect((await openmaic('profile', 'set', '--nickname', '')).stdout).toBe('Saved the profile\n');
  expect(updates[0].body).toEqual({ expectedSeq: 4, nickname: '' });
});

it('needs something to change', async () => {
  const updates = await runtime({ [READ]: [200, PROFILE] });
  const { code, stderr } = await openmaic('profile', 'set');
  expect(code).toBe(EXIT.usage);
  expect(stderr).toContain('--nickname <name>');
  expect(updates).toEqual([]);
});

it.each([
  [404, 'NOT_FOUND', 'x', 'This installation keeps the profile in each browser'],
  [409, 'CONFLICT', 'x', 'Run the command again.'],
  [400, 'INVALID_REQUEST', 'Expected fewer characters at /bio', 'up to 2,000 characters'],
])('explains a refusal with %i %s', async (status, code, message, text) => {
  await runtime({ [READ]: [200, PROFILE], [UPDATE]: refusal(status, code, message) });
  const result = await openmaic('profile', 'set', '--bio', 'x');
  expect(result.code).toBe(EXIT.refused);
  expect(result.stderr).toContain(text);
});

it('says for a shared owner where the profile is', async () => {
  await runtime({});
  const { code, stderr } = await openmaic('profile', 'show');
  expect(code).toBe(EXIT.refused);
  expect(stderr).toContain('This installation keeps the profile in each browser (NOT_FOUND)');
});

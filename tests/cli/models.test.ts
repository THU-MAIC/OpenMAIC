/** `openmaic models` against a scripted runtime. */
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EXIT } from '@/cli/errors';
import { run } from '@/cli/run';
import { CONTRACT_VERSION } from '@/runtime/contract/generated/sdk';

import { closeLoopbackServers, startLoopback } from '../helpers/loopback-servers';
import { modelSettingsAnswer, modelSettingsReceipt } from '../helpers/model-settings-view';
import { makeView, withLlm, withSlots, workspaceProvider } from '../model-settings/fixtures';

let directory: string;
let file: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-cli-models-'));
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
    timings: { requestTimeoutMs: 300, firstDelayMs: 5, maxDelayMs: 20, giveUpAfterMs: 300 },
  });
  return { code, ...written };
}

type Answer = readonly [status: number, body: unknown, delayMs?: number];

const LIST = 'GET /v1/model-settings';
const UPDATE = 'POST /v1/model-settings/update';
const CHECK = 'POST /v1/providers/acme/check';

async function runtime(answers: Record<string, Answer>, features = ['model-settings']) {
  const requests: { path: string; key?: string; body?: unknown }[] = [];
  const { origin } = await startLoopback((req, res, bytes) => {
    const at = `${req.method} ${req.url}`;
    if (at === 'GET /v1/capabilities') {
      const versions = { contractVersion: CONTRACT_VERSION, runtimeVersion: '0.0.0' };
      return send(res, 200, { ...versions, features, principal: {} });
    }
    requests.push({
      path: at,
      key: req.headers['idempotency-key'] as string | undefined,
      body: bytes.length ? (JSON.parse(bytes.toString()) as unknown) : undefined,
    });
    const [status, body, delayMs] = answers[at] ?? refusal(404, 'NOT_FOUND');
    if (!delayMs) return send(res, status, body);
    setTimeout(() => send(res, status, body), delayMs);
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

const settings = modelSettingsAnswer(
  withSlots(withLlm(makeView({ revision: 4, providers: [workspaceProvider('acme')] })), {
    'course.outline': {
      source: { kind: 'inherited', from: 'llm' },
      effective: {
        status: 'assigned',
        resolvedAt: 'llm',
        source: 'workspace',
        requirements: [],
        providerId: 'acme',
        providerSource: 'workspace',
        presetId: 'acme',
        registryId: 'x',
        modelId: 'acme-large',
      },
    },
    tts: { locked: true, effective: { status: 'disabled', resolvedAt: 'tts', source: 'locked' } },
    image: { effective: { status: 'invalid', message: 'Provider "gone" is missing' } },
  }),
);

describe('openmaic models list', () => {
  it('shows the providers, and what each slot uses and whether it is locked', async () => {
    await runtime({ [LIST]: [200, settings] });
    const { code, stdout } = await openmaic('models', 'list');
    expect(code).toBe(EXIT.ok);
    const line = (start: string) => stdout.split('\n').find((text) => text.startsWith(start));
    expect(line('acme')).toMatch(/Acme.*chat/);
    expect(line('llm')).toMatch(/acme:acme-large$/);
    expect(line('course.outline')).toMatch(/acme:acme-large \(as llm\)$/);
    expect(line('tts')).toMatch(/off +locked by the deployment$/);
    expect(line('image')).toContain('invalid: Provider "gone" is missing');
  });

  it('prints the settings as the runtime answers them with --json', async () => {
    await runtime({ [LIST]: [200, settings] });
    const { stdout } = await openmaic('models', 'list', '--json');
    expect(JSON.parse(stdout)).toEqual(JSON.parse(JSON.stringify(settings)));
  });

  it('says so when the runtime does not serve them', async () => {
    const requests = await runtime({}, ['courses']);
    expect((await openmaic('models', 'list')).code).not.toBe(EXIT.ok);
    expect(requests).toEqual([]);
  });
});

describe('openmaic models set', () => {
  it.each([
    ['acme:acme-small', 'acme:acme-small', 'llm now uses acme:acme-small'],
    ['off', null, 'Turned llm off'],
  ])('sends %s against the settings it read', async (value, assignment, said) => {
    const requests = await runtime({
      [LIST]: [200, settings],
      [UPDATE]: [202, modelSettingsReceipt(5)],
    });
    const { code, stdout } = await openmaic('models', 'set', 'llm', value);
    expect(code).toBe(EXIT.ok);
    expect(stdout).toContain(said);
    expect(requests[1]).toEqual({
      path: UPDATE,
      key: expect.any(String),
      body: { expectedSeq: 4, change: { kind: 'slots', set: { llm: assignment } } },
    });
  });

  it.each([
    [409, 'SLOT_LOCKED', 'The deployment fixed this slot'],
    [409, 'CONFLICT', 'changed elsewhere meanwhile'],
    [400, 'UNKNOWN_SLOT', 'There is no such slot'],
    [400, 'INVALID_ASSIGNMENT', 'Said by the runtime'],
  ])('explains a refusal: %i %s', async (status, refused, said) => {
    await runtime({ [LIST]: [200, settings], [UPDATE]: refusal(status, refused) });
    const { code, stdout, stderr } = await openmaic('models', 'set', 'llm', 'off');
    expect(code).toBe(EXIT.refused);
    expect(stdout).toBe('');
    expect(stderr).toContain(said);
  });

  it('asks for both arguments', async () => {
    const requests = await runtime({});
    expect((await openmaic('models', 'set', 'llm')).code).toBe(EXIT.usage);
    expect(requests).toEqual([]);
  });
});

describe('openmaic models test', () => {
  const working = [200, { message: 'Connection successful' }] as const;

  it('tries the model that a slot uses, or the one it is given', async () => {
    const requests = await runtime({ [LIST]: [200, settings], [CHECK]: working });
    const { code, stdout } = await openmaic('models', 'test', 'acme');
    expect(code).toBe(EXIT.ok);
    expect(stdout).toContain('Connection successful');
    await openmaic('models', 'test', 'acme', '--model', 'acme-small');
    expect(requests.filter(({ path: at }) => at === CHECK).map(({ body }) => body)).toEqual([
      { capability: 'chat', model: 'acme-large' },
      { capability: 'chat', model: 'acme-small' },
    ]);
  });

  it('waits for a slow model instead of asking it again', async () => {
    const requests = await runtime({ [LIST]: [200, settings], [CHECK]: [...working, 600] });
    expect((await openmaic('models', 'test', 'acme')).code).toBe(EXIT.ok);
    expect(requests.filter(({ path: at }) => at === CHECK)).toHaveLength(1);
  });

  it('ends with 1 for a provider that does not work, and one that is not there', async () => {
    const requests = await runtime({
      [LIST]: [200, settings],
      [CHECK]: refusal(403, 'INVALID_CREDENTIALS', 'API key is invalid or expired'),
    });
    const { code, stderr } = await openmaic('models', 'test', 'acme');
    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain('API key is invalid or expired');
    requests.length = 0;
    const missing = await openmaic('models', 'test', 'gone');
    expect(missing.code).toBe(EXIT.refused);
    expect(missing.stderr).toContain('There is no provider gone');
    expect(requests.map(({ path: at }) => at)).toEqual([LIST]);
  });
});

/**
 * `openmaic skills` against a scripted runtime. `cli-smoke.pg.test.ts` runs it
 * against a real one.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EXIT } from '@/cli/errors';
import { run } from '@/cli/run';
import { CONTRACT_VERSION, type SkillListItem } from '@/runtime/contract/generated/sdk';

import { closeLoopbackServers, startLoopback } from '../helpers/loopback-servers';

const MARKDOWN = '---\nname: my-notes\ntitle: Søknotater\ndescription: d\n---\n\nTake notes.';

let directory: string;
let file: string;

beforeEach(() => {
  // As a home folder on Windows often is: with a space and other letters.
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-cli sørøst-'));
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

/** A runtime with these answers, by method and path; what it was asked. */
async function runtime(answers: Record<string, Answer>) {
  const requests: { path: string; key?: string; body?: unknown }[] = [];
  const { origin } = await startLoopback((req, res, bytes) => {
    const at = `${req.method} ${req.url}`;
    const send = ([status, body]: Answer) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (at === 'GET /v1/capabilities') {
      const versions = { contractVersion: CONTRACT_VERSION, runtimeVersion: '0.0.0' };
      return send([200, { ...versions, features: ['skills'], principal: {} }]);
    }
    const body = bytes.length ? (JSON.parse(bytes.toString()) as unknown) : undefined;
    requests.push({ path: at, key: req.headers['idempotency-key'] as string | undefined, body });
    send(answers[at] ?? refusal(404, 'NOT_FOUND'));
  });
  const contents = { version: 1, url: origin, token: 'secret', pid: 1, contractVersion: '0' };
  fs.writeFileSync(file, JSON.stringify(contents), { mode: 0o600 });
  return requests;
}

const refusal = (status: number, code: string): Answer => [
  status,
  { error: { code, message: 'Said by the runtime' } },
];
const receipt = (id: string): Answer => [
  202,
  { idempotencyKey: 'k', duplicate: false, resource: { type: 'skill', id }, seq: 1 },
];
const skill = (id: string, name: string, source: SkillListItem['source']): SkillListItem => ({
  ...{ id, name, source, title: name },
  description: `What ${name}\nis for`,
  hasConstraints: false,
});
const LIST = {
  'GET /v1/skills': [
    200,
    { skills: [skill('design', 'design', 'builtin'), skill('usk_1', 'my-notes', 'user')] },
  ],
} satisfies Record<string, Answer>;

describe('skills list', () => {
  it('says whose each skill is', async () => {
    await runtime(LIST);
    expect(await openmaic('skills', 'list')).toEqual({
      code: EXIT.ok,
      stdout: [
        'ID      NAME      FROM      DESCRIPTION',
        'design  design    OpenMAIC  What design is for',
        'usk_1   my-notes  you       What my-notes is for',
        '',
      ].join('\n'),
      stderr: '',
    });
  });

  it('prints the SkillList with --json', async () => {
    await runtime(LIST);
    const { code, stdout } = await openmaic('skills', 'list', '--json');
    expect(code).toBe(EXIT.ok);
    expect(JSON.parse(stdout)).toEqual(LIST['GET /v1/skills'][1]);
  });
});

describe('skills add', () => {
  const added = { 'POST /v1/skills': receipt('usk_1') };

  it('sends the SKILL.md of a folder', async () => {
    const folder = path.join(directory, 'my notes');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'SKILL.md'), MARKDOWN);
    fs.writeFileSync(path.join(folder, 'other.txt'), 'not sent');
    const requests = await runtime(added);
    // With the separator at its end, as a shell completes a folder.
    expect(await openmaic('skills', 'add', folder + path.sep)).toEqual({
      code: EXIT.ok,
      stdout: 'usk_1\n',
      stderr: '',
    });
    expect(requests).toEqual([
      {
        path: 'POST /v1/skills',
        key: expect.any(String),
        body: { fileName: 'SKILL.md', content: Buffer.from(MARKDOWN).toString('base64') },
      },
    ]);
  });

  it('sends a zip as it is', async () => {
    const zip = path.join(directory, 'søk.zip');
    const bytes = Buffer.from([0x50, 0x4b, 0, 0xff]);
    fs.writeFileSync(zip, bytes);
    const requests = await runtime(added);
    const { code, stdout } = await openmaic('skills', 'add', zip, '--json');
    expect(code).toBe(EXIT.ok);
    expect(JSON.parse(stdout)).toEqual(added['POST /v1/skills'][1]);
    expect(requests[0]!.body).toEqual({ fileName: 'søk.zip', content: bytes.toString('base64') });
  });

  it('refuses what it cannot send without a request', async () => {
    const requests = await runtime(added);
    const at = (name: string, content: string | Buffer) => {
      fs.writeFileSync(path.join(directory, name), content);
      return path.join(directory, name);
    };
    const empty = path.join(directory, 'empty');
    fs.mkdirSync(empty);
    for (const [source, said] of [
      [empty, 'has no SKILL.md'],
      [path.join(directory, 'missing'), 'ENOENT'],
      [at('empty.zip', ''), 'is empty'],
      [at('large.zip', Buffer.alloc(1024 * 1024 + 1)), '1 MB'],
    ] as const) {
      const { code, stdout, stderr } = await openmaic('skills', 'add', source);
      expect({ code, stdout }).toEqual({ code: EXIT.usage, stdout: '' });
      expect(stderr).toContain(said);
    }
    expect((await openmaic('skills', 'add')).code).toBe(EXIT.usage);
    expect(requests).toEqual([]);
  });

  it.each([
    ['SKILL_DUPLICATE', 'openmaic skills remove <name>'],
    ['SKILL_LIMIT_REACHED', 'as many skills'],
    ['SKILL_INVALID', 'Said by the runtime'],
  ])('explains %s', async (code, said) => {
    await runtime({ 'POST /v1/skills': refusal(409, code) });
    const answer = await openmaic('skills', 'add', writeSkill());
    expect(answer.code).toBe(EXIT.refused);
    expect(answer.stderr).toContain(said);
    expect(answer.stderr).toContain(code);
  });

  function writeSkill() {
    fs.writeFileSync(path.join(directory, 'SKILL.md'), MARKDOWN);
    return directory;
  }
});

describe('skills remove', () => {
  it.each(['my-notes', '/my-notes', 'My-Notes'])('finds the skill named %s', async (name) => {
    const requests = await runtime({ ...LIST, 'POST /v1/skills/usk_1/delete': receipt('usk_1') });
    expect(await openmaic('skills', 'remove', name)).toEqual({
      code: EXIT.ok,
      stdout: 'Removed the skill my-notes\n',
      stderr: '',
    });
    expect(requests.map((request) => request.path)).toEqual([
      'GET /v1/skills',
      'POST /v1/skills/usk_1/delete',
    ]);
  });

  it.each([
    ['design', 'comes with OpenMAIC'],
    ['my-other', 'no such skill'],
  ])('refuses %s', async (name, said) => {
    const requests = await runtime(LIST);
    const { code, stderr } = await openmaic('skills', 'remove', name);
    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain(said);
    expect(requests).toHaveLength(1);
  });
});

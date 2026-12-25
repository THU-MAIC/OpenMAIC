/**
 * `openmaic class ask` as a user runs it: real CLI processes against the real
 * classroom operations and PostgreSQL. No runtime registers these operations
 * yet, so the runtime is the one of their own tests, and it offers them here.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { owner, stream, useClassroomWrite } from '../kernel/server/classroom-write-fixture';
import * as models from '@/lib/server/resolve-model';

vi.mock('@/runtime/handlers/capabilities', async (original) => {
  const { getCapabilities } = await original<typeof import('@/runtime/handlers/capabilities')>();
  return {
    getCapabilities: async (...args: Parameters<typeof getCapabilities>) => {
      const answer = (await getCapabilities(...args)) as { body: { features: string[] } };
      answer.body.features.push('classroom-chats');
      return answer;
    },
  };
});
// The connection file's token acts as the owner of the courses.
vi.mock('@/runtime/server/local-owner', () => ({
  resolveLocalOwner: () => ({
    ownerId: owner,
    kind: 'user',
    roles: new Set(),
    assurance: 'verified',
  }),
}));

describe.skipIf(!process.env.PG_CONTRACT_URL)('openmaic class ask', () => {
  const app = useClassroomWrite('openmaic_cli_classroom');
  afterEach(() => vi.restoreAllMocks());

  function openmaic(...args: string[]) {
    const child = spawn(process.execPath, [path.resolve('cli/openmaic.mjs'), ...args], {
      env: {
        PATH: process.env.PATH ?? '',
        OPENMAIC_RUNTIME_CONNECTION_FILE: app.kernel.handle.connectionFile,
      } as Record<string, string> as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const written = { stdout: '', stderr: '' };
    child.stdout.setEncoding('utf8').on('data', (chunk) => (written.stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (written.stderr += chunk));
    const finished = new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve) => child.once('close', (code) => resolve({ code, ...written })),
    );
    return { child, written, finished };
  }
  const ask = (courseId: string, ...options: string[]) =>
    openmaic('class', 'ask', courseId, 'Why green?', ...options);

  /** After so many answers the model says nothing until it is let go on. */
  function silentAfter(answers: number) {
    const gate = Promise.withResolvers<void>();
    const answer = stream.getMockImplementation()!;
    stream.mockImplementation((...args: unknown[]) =>
      stream.mock.calls.length <= answers
        ? answer(...args)
        : {
            fullStream: (async function* () {
              await gate.promise;
            })(),
            usage: gate.promise,
          },
    );
    return gate;
  }

  it('prints the answer, and the events with --json', async () => {
    const { courseId, selection } = await app.course();
    expect(await ask(courseId, '--page', '1').finished).toEqual({
      code: 0,
      stdout: 'AI teacher: A🍎hidden\n',
      stderr: '',
    });
    const { code, stdout } = await ask(courseId, '--page', selection.sceneId, '--json').finished;
    expect(code).toBe(0);
    const lines = stdout
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ duplicate: false, resource: { type: 'classroom_chat' } });
    expect(lines[1]).toMatchObject({ type: 'turn_started', seq: 1, question: 'Why green?' });
    expect(lines.at(-1)).toMatchObject({
      type: 'snapshot',
      snapshot: { courseId, status: 'generated', fragments: [{ text: 'A🍎hidden' }] },
    });
  }, 60_000);

  it('refuses a course that is not there and one of another owner', async () => {
    const { courseId } = await app.course(true);
    for (const id of [courseId, 'nope']) {
      expect(await ask(id).finished).toMatchObject({
        code: 4,
        stdout: '',
        stderr: expect.stringContaining('There is no such course in this library'),
      });
    }
    expect(stream).not.toHaveBeenCalled();
  }, 60_000);

  it('refuses when no model is set up, and when the classroom is busy', async () => {
    const { courseId, input } = await app.course();
    vi.spyOn(models, 'resolveModel').mockRejectedValueOnce(new Error('No model'));
    expect(await ask(courseId).finished).toMatchObject({
      code: 4,
      stdout: '',
      stderr: expect.stringContaining('Check that a model is set up'),
    });

    const gate = silentAfter(0);
    try {
      await app.client.startClassroomChat(input('one'));
      await app.client.startClassroomChat(input('two'));
      expect(await ask(courseId).finished).toMatchObject({
        code: 4,
        stderr: expect.stringContaining('The classroom is busy'),
      });
    } finally {
      gate.resolve();
    }
  }, 60_000);

  // There, `kill` ends the process at once: only the console sends Ctrl-C.
  it.skipIf(process.platform === 'win32')(
    'stops the answer on Ctrl-C',
    async () => {
      const { courseId } = await app.course();
      // The teacher speaks; the turn does not end after that.
      const gate = silentAfter(2);
      try {
        const asking = ask(courseId);
        await expect.poll(() => asking.written.stdout, { timeout: 30_000 }).toContain('A🍎hidden');
        // Twice, as it arrives under `pnpm openmaic`.
        asking.child.kill('SIGINT');
        asking.child.kill('SIGINT');
        expect(await asking.finished).toEqual({
          code: 130,
          stdout: 'AI teacher: A🍎hidden',
          stderr: '\nStopped the answer.\n',
        });
        const { rows } = await app.kernel.pool.query(
          `SELECT id FROM runtime_sessions WHERE stage_id = $1`,
          [courseId],
        );
        const id = String(rows[0].id).replace('native-conversation:', '');
        expect(await app.client.getClassroomChatSnapshot({ id })).toMatchObject({
          status: 'stopped',
          position: { offset: 'A🍎hidden'.length },
          fragments: [{ text: 'A🍎hidden' }],
        });
      } finally {
        gate.resolve();
      }
    },
    60_000,
  );
});

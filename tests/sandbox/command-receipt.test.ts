import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, readFile, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { expect, it as vitestIt, onTestFinished, vi } from 'vitest';
import { COMMAND_RUNNER } from '@/lib/server/sandbox/command-runner';

vi.mock('server-only', () => ({}));

// The supervisor runs in the Linux sandbox.
const it = vitestIt.skipIf(process.platform === 'win32');

it('settles only an unclaimed test and leaves a claimed supervisor in control of its result', async () => {
  const run = (spec: Record<string, unknown>) =>
    promisify(execFile)('python3', [
      '-c',
      COMMAND_RUNNER,
      Buffer.from(JSON.stringify(spec)).toString('base64'),
    ]);
  for (const claimed of [false, true]) {
    const id = randomUUID();
    const root = `/tmp/openmaic-commands/${id}`;
    const status = async () => JSON.parse(await readFile(root + '/status.json', 'utf8'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const spec = { id, cwd: '/tmp', command: 'sleep 0.4; echo complete', timeoutMs: 5000 };
    const original = claimed ? run(spec) : undefined;
    if (claimed) await vi.waitFor(async () => expect((await status()).state).toBe('running'));
    await run({ id, onlyIfUnclaimed: true });
    await (original ?? run(spec));
    const result = await status();
    if (claimed) {
      expect(result).toMatchObject({ state: 'exited', exitCode: 0, stdout: 'complete\n' });
      await expect(access(root + '/cancel')).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      expect(result).toMatchObject({ state: 'cancelled', exitCode: null, stdout: '' });
      await access(root + '/cancel');
    }
  }
});

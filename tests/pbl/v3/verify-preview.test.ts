import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { assembleProject } from '@/lib/server/pbl-v3/generation/author';
import { previewCommand } from '@/lib/server/pbl-v3/generation/verify-preview';
import { javaDraft, pythonDraft } from './author-fixture';

vi.mock('server-only', () => ({}));

async function loopbackPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await promisify(server.close.bind(server))();
  if (!address || typeof address === 'string') throw Error('No TCP address.');
  return address.port;
}

// Only these handwritten fixtures are run locally. Generated projects always use SandboxService.
it.runIf(process.env.PBL_PREVIEW_TOOLCHAINS === '1').each([pythonDraft(), javaDraft()])(
  'loads the standalone document and exercises the $profile service before and after implementation',
  async (draft) => {
    const port = await loopbackPort();
    draft.application.port = port;
    if (draft.profile === 'python3') {
      draft.starter['serve.py'] = draft.starter['serve.py']!.replace(
        "'0.0.0.0', 8713",
        "'127.0.0.1', " + port,
      );
    } else {
      draft.starter['src/App.java'] = draft.starter['src/App.java']!.replace(
        'new InetSocketAddress(8921)',
        'new InetSocketAddress("127.0.0.1", ' + port + ')',
      );
    }
    const candidate = assembleProject(draft);
    const root = await mkdtemp(join(tmpdir(), 'pbl-preview-'));
    try {
      for (const solved of [false, true]) {
        const cwd = join(root, solved ? 'reference' : 'starter');
        const files = { ...candidate.project.files, ...(solved ? candidate.reference : {}) };
        for (const [path, text] of Object.entries(files)) {
          await mkdir(dirname(join(cwd, path)), { recursive: true });
          await writeFile(join(cwd, path), text);
        }
        const { stdout } = await promisify(execFile)(
          '/bin/sh',
          ['-c', previewCommand(candidate, solved)],
          {
            cwd,
            env: { NODE_ENV: 'test', PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: cwd },
            timeout: 45000,
          },
        );
        expect(stdout.trim()).toBe('preview-ok');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  100000,
);

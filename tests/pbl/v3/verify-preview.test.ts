import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { compileSource } from '@/lib/server/pbl-v3/generation/source';
import { previewCommand, previewImages } from '@/lib/server/pbl-v3/generation/verify-preview';
import { authorSource, javaDraft, pythonDraft } from './author-fixture';

vi.mock('server-only', () => ({}));

it('does not forward logs, broken frames, other image formats or a different viewport', async () => {
  const image = sharp({ create: { width: 1280, height: 720, channels: 3, background: 'white' } });
  const encode = async (input: typeof image) => (await input.toBuffer()).toString('base64');
  const jpeg = await encode(image.clone().jpeg());
  for (const bad of [
    'private diagnostics',
    jpeg + '!',
    '/9j/' + 'A'.repeat(120000),
    await encode(image.clone().png()),
    await encode(image.clone().resize(50).jpeg()),
    jpeg.slice(0, 100),
  ]) {
    expect(await previewImages(jpeg + '\n' + bad)).toBeUndefined();
  }
  expect(await previewImages('arbitrary output')).toBeUndefined();
  expect(await previewImages(jpeg)).toBeUndefined();
});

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
  'loads the standalone document and exercises the $profile service with starter and both equivalent implementations',
  async (draft) => {
    const port = await loopbackPort();
    draft.application.port = port;
    if (draft.profile === 'python3') {
      draft.starter['serve.py'] = draft.starter['serve.py']!.replace(
        "'0.0.0.0', 8713",
        "'0.0.0.0', " + port,
      );
    } else {
      draft.starter['src/App.java'] = draft.starter['src/App.java']!.replace(
        'new InetSocketAddress(8921)',
        'new InetSocketAddress(' + port + ')',
      );
    }
    const candidate = compileSource(authorSource(draft));
    const root = await mkdtemp(join(tmpdir(), 'pbl-preview-'));
    try {
      for (const [index, patch] of [
        {},
        candidate.reference,
        candidate.alternatives[0]!.files,
      ].entries()) {
        const solved = index !== 0;
        const cwd = join(root, String(index));
        const files = { ...candidate.project.files, ...patch };
        for (const [path, text] of Object.entries(files)) {
          await mkdir(dirname(join(cwd, path)), { recursive: true });
          await writeFile(join(cwd, path), text);
        }
        const run = (command: string) =>
          promisify(execFile)('/bin/sh', ['-c', command], {
            cwd,
            env: { NODE_ENV: 'test', PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: cwd },
            timeout: 45000,
          });
        const { stdout, stderr } = await run(
          previewCommand(candidate, solved, index === 1 ? 'shots.txt' : undefined),
        );
        expect(stdout.trim()).toBe('preview-ok');
        expect(stderr).not.toContain('/9j/');
        const shots = readFile(join(cwd, 'shots.txt'), 'utf8');
        if (index === 1) {
          const images = await previewImages(await shots);
          expect(images).toHaveLength(2);
          expect(images![0]!.data === images![1]!.data).toBe(false);
        } else await expect(shots).rejects.toMatchObject({ code: 'ENOENT' });
        if (index === 1 && draft.profile === 'python3') {
          const preview = {
            ...candidate.preview,
            actions: [...candidate.preview.actions, { selector: '#steps' }],
          };
          // The correct response came from an earlier action. The final click does nothing.
          await expect(run(previewCommand({ ...candidate, preview }, true))).rejects.toThrow();
          const dropdown = files['steps.html']!.replace(
            /<input [^>]+>/,
            '<select id="steps"><option>2</option><option>6</option></select>',
          );
          await writeFile(join(cwd, 'steps.html'), dropdown);
          expect((await run(previewCommand(candidate, true))).stdout.trim()).toBe('preview-ok');
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  100000,
);

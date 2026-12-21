import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { MAX_COMMAND_BYTES } from '@/lib/sandbox/types';
import { compileSource } from '@/lib/server/pbl-v3/generation/source';
import { previewCommand, previewImages } from '@/lib/server/pbl-v3/generation/verify-preview';
import { authorSource, javaDraft, pythonDraft } from './author-fixture';

vi.mock('server-only', () => ({}));

it('keeps the model probe out of ordinary previews and within the command budget', () => {
  for (const draft of [pythonDraft(), javaDraft()]) {
    const candidate = compileSource(authorSource(draft));
    const ordinary = previewCommand(candidate, true);
    expect(ordinary).not.toContain('OPENAI_API_KEY');
    expect(ordinary).not.toContain('/api/assist');
    const model = previewCommand(candidate, true, 'shots.txt', true);
    expect(model).toContain('OPENAI_API_KEY');
    expect(Buffer.byteLength(model)).toBeLessThan(MAX_COMMAND_BYTES);
  }
});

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
        if (!solved && draft.profile === 'python3') {
          // Health still succeeds. Only the request made by the button fails.
          for (const [status, code] of [
            [500, 17],
            [404, 12],
          ] as const) {
            await writeFile(
              join(cwd, 'serve.py'),
              files['serve.py']!.replace(
                'self.send_response(200)',
                `self.send_response(${status} if url.path == '/blocks' else 200)`,
              ),
            );
            await expect(run(previewCommand(candidate, false))).rejects.toMatchObject({ code });
          }
        }
        if (index === 1 && draft.profile === 'python3') {
          const missing = { ...candidate.preview, expected: 'absent from the response' };
          await expect(
            run(previewCommand({ ...candidate, preview: missing }, true)),
          ).rejects.toMatchObject({ code: 19 });
          const preview = {
            ...candidate.preview,
            actions: [...candidate.preview.actions, { selector: '#steps' }],
          };
          // The correct response came from an earlier action. The final click does nothing.
          await expect(run(previewCommand({ ...candidate, preview }, true))).rejects.toThrow();
          // A working selector with no handler is an application failure.
          // A different endpoint or a missing selector is a bad demo.
          for (const preview of [
            { ...candidate.preview, path: '/wrong' },
            { ...candidate.preview, actions: [{ selector: '#missing' }] },
          ]) {
            await expect(
              run(previewCommand({ ...candidate, preview }, true)),
            ).rejects.toMatchObject({ code: 13 });
          }
          await writeFile(
            join(cwd, 'steps.html'),
            files['steps.html']!.replace('.onclick', '.unused'),
          );
          await expect(run(previewCommand(candidate, true))).rejects.toMatchObject({ code: 16 });
          // Repeating the same input distinguishes a wrong check from
          // random data in the application request. Neither may pass.
          const post = { ...candidate.preview, method: 'POST' as const, body: '{"n":6}' };
          await writeFile(
            join(cwd, 'serve.py'),
            files['serve.py']!.replace(
              '    def do_GET(self):',
              '    def do_POST(self): self.do_GET()\n    def do_GET(self):',
            ),
          );
          for (const [value, code] of [
            ['42', 18],
            ['Math.random()', 15],
          ] as const) {
            await writeFile(
              join(cwd, 'steps.html'),
              files['steps.html']!.replace(
                'encodeURIComponent(n))',
                "encodeURIComponent(n),{method:'POST',body:JSON.stringify({n:" + value + '})})',
              ),
            );
            await expect(
              run(previewCommand({ ...candidate, preview: post }, true)),
            ).rejects.toMatchObject({ code });
          }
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

// The two handcrafted adapters use the same fixture-only ASCII fields and fixed order.
const pythonAssist = `    def do_POST(self):
        import json
        from openmaic_model import complete
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        answer = complete(data['question'], data['result'])
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(json.dumps({'answer': answer}).encode())
`;

const javaAssist = String.raw`server.createContext("/api/assist", e -> {
      String[] values = new String(e.getRequestBody().readAllBytes()).split("\"");
      String answer = OpenMAICModel.complete(values[3], values[7]);
      byte[] body = ("{\"answer\":\"" + answer + "\"}").getBytes();
      e.getResponseHeaders().set("Content-Type", "application/json");
      e.sendResponseHeaders(200, body.length);
      e.getResponseBody().write(body);
      e.close();
    });
    `;

it.runIf(process.env.PBL_PREVIEW_TOOLCHAINS === '1').each([pythonDraft(), javaDraft()])(
  'proves an explicit $profile model request and visible answer with no external service',
  async (draft) => {
    const port = await loopbackPort();
    draft.application.port = port;
    const java = draft.profile === 'java';
    // Linux preview ingress checks the app's wildcard listener. The model stays on loopback.
    const host = process.platform === 'linux' ? '0.0.0.0' : '127.0.0.1';
    if (java) {
      draft.starter['src/App.java'] = draft.starter['src/App.java']!.replace(
        'new InetSocketAddress(8921)',
        `new InetSocketAddress("${host}", ${port})`,
      ).replace('server.start();', javaAssist + 'server.start();');
    } else {
      draft.starter['serve.py'] = draft.starter['serve.py']!.replace(
        "'0.0.0.0', 8713",
        `'${host}', ${port}`,
      ).replace('    def do_GET', pythonAssist + '    def do_GET');
    }
    const html = draft.application.frontendPath;
    if (java) {
      draft.starter[html] = draft.starter[html]!.replace(
        'const response = await fetch',
        'document.querySelector("h1").dataset.choice = b.textContent; const response = await fetch',
      );
    }
    draft.starter[html] += `
<button id="project-ai">Explain</button><output id="project-answer"></output>
<script>
document.querySelector('#project-ai').onclick = async () => {
  const question = ${java ? "document.querySelector('h1').dataset.choice" : "document.querySelector('#steps').value"};
  const result = document.querySelector('${java ? 'h1' : '#total'}').textContent.split(' ').pop();
  const response = await fetch('/api/assist', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({question,result})
  });
  const output = document.querySelector('#project-answer');
  if (!response.ok) { output.textContent = 'Try again'; return; }
  output.textContent = (await response.json()).answer;
};
</script>`;
    const source = authorSource(draft);
    const candidate = compileSource({ ...source, design: { ...source.design, model: true } });
    const cwd = await mkdtemp(join(tmpdir(), 'pbl-model-preview-'));
    const run = (reference: boolean) =>
      promisify(execFile)(
        '/bin/sh',
        ['-c', previewCommand(candidate, reference, undefined, true)],
        {
          cwd,
          env: { NODE_ENV: 'test', PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: cwd },
          timeout: 45000,
        },
      );
    try {
      for (const [path, text] of Object.entries(candidate.project.files)) {
        await mkdir(dirname(join(cwd, path)), { recursive: true });
        await writeFile(join(cwd, path), text);
      }
      expect((await run(false)).stdout.trim()).toBe('preview-ok');
      for (const [path, text] of Object.entries(candidate.reference))
        await writeFile(join(cwd, path), text);
      expect((await run(true)).stdout.trim()).toBe('preview-ok');
      const ui = draft.starter[html]!;
      // Each page sends the very same data to its backend and the model.
      // The input control and the primary response are independent witnesses.
      for (const payload of [
        "{question:'Explain',result:'sample'}",
        java ? "{question:'Breakfast',result}" : "{question:'16',result}",
        "{question,result:'old output'}",
      ]) {
        await writeFile(join(cwd, html), ui.replace('{question,result}', payload));
        await expect(run(true)).rejects.toMatchObject({ code: 14 });
      }
      if (java) return;

      const backend = draft.starter['serve.py']!;
      // Capture this run's random result rather than predicting it in a check.
      const random = backend.replace(
        'self.wfile.write(text.encode())',
        `import secrets, json
        self.wfile.write(json.dumps({'result': text + '-' + secrets.token_hex(8)}).encode())`,
      );
      const product = ui.replace('await response.text()', '(await response.json()).result');
      await writeFile(join(cwd, html), product);
      await writeFile(join(cwd, 'serve.py'), random);
      expect((await run(true)).stdout.trim()).toBe('preview-ok');
      await writeFile(
        join(cwd, html),
        product.replace('{question,result}', "{question,result:'21'}"),
      );
      await expect(run(true)).rejects.toMatchObject({ code: 14 });
      for (const [page, server] of [
        [ui + '<script>document.querySelector("#project-ai").click()</script>', backend],
        [ui, backend.replace("complete(data['question'], data['result'])", "'local answer'")],
        [ui, backend.replace("data['result']", "'unrelated result'")],
        [
          ui.replace(
            "output.textContent = 'Try again'",
            "document.querySelector('#project-ai').disabled = true",
          ),
          backend,
        ],
        [ui.replace('id="project-answer"', 'id="project-answer" hidden'), backend],
      ] as const) {
        await writeFile(join(cwd, html), page);
        await writeFile(join(cwd, 'serve.py'), server);
        await expect(run(true)).rejects.toMatchObject({ code: 14 });
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
  100000,
);

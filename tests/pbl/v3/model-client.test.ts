import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { modelClientFiles } from '@/lib/server/pbl-v3/generation/model-client';

vi.mock('server-only', () => ({}));

it('shares a single model protocol between the two application profiles', () => {
  const python = modelClientFiles('python3');
  expect(Object.keys(python)).toEqual(['openmaic_model.py']);
  expect(modelClientFiles('java')).toEqual({ ...python, 'OpenMAICModel.java': expect.any(String) });
});

const javaMain = `public class Main {
    public static void main(String[] args) throws Exception {
        String answer = OpenMAICModel.complete(args[0], args[1]);
        System.out.write(answer.getBytes(java.nio.charset.StandardCharsets.UTF_8));
    }
}`;

const pythonMain = `import sys
from openmaic_model import complete
sys.stdout.buffer.write(complete(sys.argv[1], sys.argv[2]).encode("utf-8"))`;

// Handwritten host clients only. No provider, user configuration or generated code.
it.runIf(process.env.PBL_PREVIEW_TOOLCHAINS === '1').each(['python3', 'java'] as const)(
  'uses the scoped runtime endpoint and fails closed with %s',
  async (profile) => {
    const cwd = await mkdtemp(join(tmpdir(), 'pbl-client-'));
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'test',
      PATH: process.env.PATH,
      HOME: cwd,
      LANG: 'en_US.UTF-8',
      TMPDIR: cwd,
    };
    const question = 'How did the "first" round go?\n結果は？';
    const result = '{"score":12,"team":"🦉"}';
    const answer = 'Score: 12 🦉';
    const response = (content: string) => JSON.stringify({ choices: [{ message: { content } }] });
    let status = 200;
    let body = response('  ' + answer + '\n');
    const requests: unknown[] = [];
    const server = createServer(async (req, res) => {
      let data = '';
      req.setEncoding('utf8');
      for await (const chunk of req) data += chunk;
      requests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        contentType: req.headers['content-type'],
        body: data && JSON.parse(data),
      });
      res.writeHead(status, status === 307 ? { location: '/other' } : {});
      res.end(body);
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('Expected a loopback port.');
      const endpoint = `http://127.0.0.1:${address.port}/runtime/v1/`;
      for (const [file, code] of Object.entries(modelClientFiles(profile))) {
        await writeFile(join(cwd, file), code);
      }
      if (profile === 'java') {
        await writeFile(join(cwd, 'Main.java'), javaMain);
        await promisify(execFile)('javac', ['Main.java', 'OpenMAICModel.java'], { cwd, env });
      }
      const run = (q = question, r = result, overrides = {}) =>
        promisify(execFile)(
          profile === 'java' ? 'java' : 'python3',
          [...(profile === 'java' ? ['Main'] : ['-B', '-c', pythonMain]), q, r],
          {
            cwd,
            timeout: 26000,
            env: {
              ...env,
              OPENAI_BASE_URL: endpoint,
              OPENAI_MODEL: 'project',
              OPENAI_API_KEY: 'test-scoped-token',
              ...overrides,
            },
          },
        );
      expect((await run()).stdout).toBe(answer);
      expect(requests).toEqual([
        {
          method: 'POST',
          url: '/runtime/v1/chat/completions',
          authorization: 'Bearer test-scoped-token',
          contentType: 'application/json',
          body: {
            model: 'project',
            stream: false,
            max_tokens: 768,
            messages: [
              { role: 'system', content: expect.any(String) },
              { role: 'user', content: expect.any(String) },
            ],
          },
        },
      ]);
      const first = requests[0] as { body: { messages: { content: string }[] } };
      expect(JSON.parse(first.body.messages[1]!.content)).toEqual({ question, result });

      for (const [code, content] of [
        [200, response('  ')],
        [200, response('x'.repeat(4001))],
        [200, ' '.repeat(65536) + response('too large')],
        [200, 'invalid response with private diagnostics'],
        [503, 'private diagnostics and test-scoped-token'],
        [307, response('unexpected redirect')],
      ] as const) {
        status = code;
        body = content;
        const count = requests.length;
        const { stdout, stderr } = await run().catch(
          (error: { stdout: string; stderr: string }) => error,
        );
        expect(stdout).toBe('');
        expect(stderr).toContain('Project model unavailable');
        expect(stderr).not.toMatch(/private diagnostics|test-scoped-token/);
        expect(requests).toHaveLength(count + 1);
      }
      const count = requests.length;
      await expect(run(' ')).rejects.toThrow();
      await expect(run(question, '')).rejects.toThrow();
      await expect(run('x'.repeat(1201))).rejects.toThrow();
      await expect(run(question, 'x'.repeat(4001))).rejects.toThrow();
      await expect(run(question, result, { OPENAI_MODEL: 'other' })).rejects.toThrow();
      await expect(run(question, result, { OPENAI_API_KEY: '' })).rejects.toThrow();
      await expect(
        run(question, result, { OPENAI_BASE_URL: endpoint + '?other' }),
      ).rejects.toThrow();
      expect(requests).toHaveLength(count);
    } finally {
      if (server.listening) await promisify(server.close.bind(server))();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  60000,
);

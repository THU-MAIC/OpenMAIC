import { expect, vi } from 'vitest';
import { run } from '@/cli/run';
import { throughWebServer } from '../../helpers/web-server';

// Drop only the last hop. The web route, Runtime listener and database really
// handle the request; the CLI has no access to the browser's state.
export async function loseStudyResponse(
  endpoint: { url: string; serviceKey: string },
  path: string,
  key: string,
  send: () => Promise<unknown>,
) {
  const { OPENMAIC_RUNTIME_URL, OPENMAIC_RUNTIME_SERVICE_KEY } = process.env;
  vi.stubEnv('OPENMAIC_RUNTIME_URL', endpoint.url);
  vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', endpoint.serviceKey);
  const original = globalThis.fetch;
  let seq: number | undefined;
  const browser = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (url !== '/api/v1/pbl-studies' + path) return original(url, init);
    const response = await throughWebServer(new Request('http://localhost' + url, init));
    expect(response.status).toBe(202);
    const receipt = await response.json();
    expect(receipt).toMatchObject({ idempotencyKey: key, duplicate: false });
    seq = receipt.seq;
    throw new TypeError('Connection lost after acceptance');
  });
  try {
    await expect(send()).rejects.toMatchObject({
      cause: { message: 'Connection lost after acceptance' },
    });
    return seq;
  } finally {
    browser.mockRestore();
    vi.stubEnv('OPENMAIC_RUNTIME_URL', OPENMAIC_RUNTIME_URL);
    vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', OPENMAIC_RUNTIME_SERVICE_KEY);
  }
}

export async function studyCli(connectionFile: string, ...args: string[]) {
  let stdout = '',
    stderr = '';
  const code = await run(['studies', ...args, '--json'], {
    env: { OPENMAIC_RUNTIME_CONNECTION_FILE: connectionFile },
    signal: new AbortController().signal,
    stdout: {
      write(text) {
        stdout += text;
      },
    },
    stderr: {
      write(text) {
        stderr += text;
      },
    },
  });
  expect(code, stderr).toBe(0);
  return JSON.parse(stdout);
}

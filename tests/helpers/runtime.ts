/** A Runtime in the test's own process, which answers what `sendAsBrowser` sends. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startRuntime } from '@/runtime/start';

import { sendAsBrowser } from './browser';

export async function startTestRuntime(): Promise<{
  connectionFile: string;
  close(): Promise<void>;
}> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-test-runtime-'));
  const connectionFile = path.join(directory, 'connection.json');
  const runtime = await startRuntime({
    workers: false,
    httpRoutes: [],
    env: { OPENMAIC_RUNTIME_CONNECTION_FILE: connectionFile },
  });
  const before = process.env.TEST_RUNTIME_URL;
  process.env.TEST_RUNTIME_URL = runtime.url;
  return {
    connectionFile,
    async close() {
      await runtime.close();
      if (before === undefined) delete process.env.TEST_RUNTIME_URL;
      else process.env.TEST_RUNTIME_URL = before;
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

/** A request of a page to `/api/v1`. */
export async function v1(
  method: 'GET' | 'POST',
  path: string,
  headers: Record<string, string> = {},
  body: object = {},
): Promise<Response> {
  const url = `http://localhost/api/v1${path}`;
  if (method === 'GET') return sendAsBrowser(new Request(url, { headers }));
  return sendAsBrowser(
    new Request(url, {
      method,
      headers: {
        'content-type': 'application/json',
        'idempotency-key': crypto.randomUUID(),
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
}

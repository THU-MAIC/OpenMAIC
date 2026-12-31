/**
 * A Runtime for the web server's routes, in the test's own process: for suites
 * that call the routes which forward to it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startRuntime } from '@/runtime/start';

import { throughWebServer } from './web-server';

const SERVICE_KEY = 'k'.repeat(48);

export async function startTestRuntime(): Promise<{
  connectionFile: string;
  close(): Promise<void>;
}> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-web-runtime-'));
  const connectionFile = path.join(directory, 'connection.json');
  const runtime = await startRuntime({
    workers: false,
    env: {
      OPENMAIC_RUNTIME_CONNECTION_FILE: connectionFile,
      OPENMAIC_RUNTIME_SERVICE_KEY: SERVICE_KEY,
    },
  });
  const settings = {
    OPENMAIC_RUNTIME_URL: runtime.url,
    OPENMAIC_RUNTIME_SERVICE_KEY: SERVICE_KEY,
  };
  const before = Object.keys(settings).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, settings);
  return {
    connectionFile,
    async close() {
      await runtime.close();
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

/** A request of a page to `/api/v1`, which the web server sends on to the Runtime. */
export async function v1(
  method: 'GET' | 'POST',
  path: string,
  headers: Record<string, string> = {},
  body: object = {},
): Promise<Response> {
  const url = `http://localhost/api/v1${path}`;
  if (method === 'GET') return throughWebServer(new Request(url, { headers }));
  return throughWebServer(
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

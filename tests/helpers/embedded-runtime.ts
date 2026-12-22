/**
 * The Runtime a web server starts in its own process (`runtime/embedded.ts`),
 * for suites that call the routes which forward to it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { vi } from 'vitest';

import { setEmbeddedEndpoint } from '@/lib/server/runtime-forward/endpoint';

export async function startTestEmbeddedRuntime(): Promise<{
  connectionFile: string;
  close(): Promise<void>;
}> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-embedded-'));
  const connectionFile = path.join(directory, 'connection.json');
  const { startEmbeddedRuntime } =
    await vi.importActual<typeof import('@/runtime/embedded')>('@/runtime/embedded');
  const previous = process.env.OPENMAIC_RUNTIME_CONNECTION_FILE;
  process.env.OPENMAIC_RUNTIME_CONNECTION_FILE = connectionFile;
  try {
    const runtime = (await startEmbeddedRuntime())!;
    return {
      connectionFile,
      async close() {
        await runtime.close();
        setEmbeddedEndpoint(undefined);
        fs.rmSync(directory, { recursive: true, force: true });
      },
    };
  } finally {
    if (previous === undefined) delete process.env.OPENMAIC_RUNTIME_CONNECTION_FILE;
    else process.env.OPENMAIC_RUNTIME_CONNECTION_FILE = previous;
  }
}

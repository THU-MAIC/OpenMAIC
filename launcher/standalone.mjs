// The Docker image's command: Next's standalone server, beside `launcher/`, with the Runtime.
import { fileURLToPath } from 'node:url';

import { startWithRuntime } from './start.mjs';

const server = new URL('../server.js', import.meta.url);
try {
  if (!(await startWithRuntime(fileURLToPath(server)))) await import(server.href);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

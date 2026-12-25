// Loaded before application code, including in the server forked by next dev.
// A disconnect belongs to this exact parent/child pair, unlike a recorded PID.
import { subscribe } from 'node:diagnostics_channel';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';

const { OPENMAIC_PROCESS_DIR: dir, OPENMAIC_ENTRY: entry } = process.env;
const server =
  process.env.NEXT_PRIVATE_WORKER &&
  process.argv[1]?.replaceAll('\\', '/').endsWith('/next/dist/server/lib/start-server.js');
if (entry && isMainThread && (process.argv[1] === entry || server)) {
  if (!process.connected) process.exit(1);
  if (dir) recordProcess();
  process.once('disconnect', () => {
    // Ask this process's ordinary shutdown handlers to stop accepting work.
    // On Windows that signal ends a process at once, without calling them.
    if (process.platform !== 'win32') process.kill(process.pid, 'SIGTERM');
    else if (!process.emit('SIGTERM', 'SIGTERM', 15)) process.exit();
  });
}

// Only with the local database, whose next start has to know what may still use it.
function recordProcess() {
  process.umask(0o077);
  // Share only the data path with server modules. Unmanaged processes retain
  // their existing defaults even when they inherit environment variables.
  globalThis[Symbol.for('openmaic.local.data')] = join(dir, '..', 'instance', 'app-data');
  const mark = (name) => writeFileSync(join(dir, name), '', { mode: 0o600 });
  mark(`pid-${process.pid}`);
  // Only probe a listener opened by a managed process, never an unrelated
  // application occupying the requested port.
  subscribe('tracing:net.server.listen:asyncEnd', ({ server }) => {
    const address = server.address();
    if (address?.address === '127.0.0.1') mark(`port-${address.port}-${process.pid}`);
  });
}

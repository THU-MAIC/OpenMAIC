/** The `openmaic` process: runs its command line on the real terminal. */
import { EXIT } from './errors';
import { run } from './run';

const interrupted = new AbortController();
// Not once: under `pnpm openmaic` one Ctrl-C arrives twice, from the terminal
// and from pnpm, and the second must not cut off what the first one prints.
process.on('SIGINT', () => interrupted.abort());
// The reader went away (`openmaic ... | head`): nobody is left to print for.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(EXIT.ok);
  throw error;
});

void run(process.argv.slice(2), {
  stdout: process.stdout,
  stderr: process.stderr,
  env: process.env,
  signal: interrupted.signal,
}).then((code) => {
  process.exitCode = code;
});

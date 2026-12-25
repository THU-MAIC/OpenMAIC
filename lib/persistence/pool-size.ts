/** node-postgres's own default, which a deployment that sets nothing keeps. */
const DEFAULT_POOL_MAX = 10;

/**
 * How many connections this process's persistence pool may open: `PG_POOL_MAX`,
 * and for the Runtime `OPENMAIC_RUNTIME_PG_POOL_MAX` before it, because one
 * command starts both processes with the same environment.
 *
 * Read at startup, so a value that is not a positive integer stops the process
 * instead of failing its first query.
 */
export function resolvePersistencePoolMax(): number {
  // Next.js sets NEXT_RUNTIME in the web server; the Runtime has none.
  const names = process.env.NEXT_RUNTIME
    ? ['PG_POOL_MAX']
    : ['OPENMAIC_RUNTIME_PG_POOL_MAX', 'PG_POOL_MAX'];
  for (const name of names) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    if (!/^[1-9]\d{0,4}$/.test(raw)) {
      throw new Error(
        `${name} must be a whole number of connections from 1 to 99999; received ${JSON.stringify(raw)}.`,
      );
    }
    return Number(raw);
  }
  return DEFAULT_POOL_MAX;
}

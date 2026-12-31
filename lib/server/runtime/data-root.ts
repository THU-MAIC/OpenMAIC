import { join } from 'node:path';

// Only the supervised Node preload (launcher/lifetime.mjs) sets this
// process-local path. In particular no deployment setting selects it.
const root = Symbol.for('openmaic.local.data');
const managed = () => (globalThis as typeof globalThis & { [root]?: string })[root];

/** Whether the launcher runs this process, with a database of its own on this computer. */
export const isManagedLocally = () => managed() !== undefined;

export function serverDataRoot(): string {
  return managed() ?? join(process.cwd(), 'data');
}

/** Present only in a process supervised with a managed local instance. */
export function localCheckpointRoot(): string | undefined {
  const data = managed();
  return data && join(data, '..', 'checkpoints');
}

import { join } from 'node:path';

// Next loads separate server bundles. Only the supervised Node preload sets
// this process-local path. In particular no deployment setting selects it.
const root = Symbol.for('openmaic.local.data');
export function serverDataRoot(): string {
  return (
    (globalThis as typeof globalThis & { [root]?: string })[root] ?? join(process.cwd(), 'data')
  );
}

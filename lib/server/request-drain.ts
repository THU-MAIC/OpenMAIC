/**
 * The order in which a stopping process lets go: first its open requests are
 * answered or cut, then the database they use is closed.
 */
import { isManagedLocally } from '@/lib/server/runtime/data-root';

const HTTP_CLOSE_GRACE_MS = 10_000;
/**
 * On a user's own computer an open page would hold the database that long too, and Windows
 * ends everything about five seconds after the window is closed.
 */
const LOCAL_HTTP_CLOSE_GRACE_MS = 1_000;

/** After it was asked to stop, how long a process may keep finishing open requests. */
export const httpCloseGraceMs = () =>
  isManagedLocally() ? LOCAL_HTTP_CLOSE_GRACE_MS : HTTP_CLOSE_GRACE_MS;

/** Stops a listener, and resolves once none of its requests is open. Safe to repeat. */
type CloseListener = () => Promise<void>;

const listeners = new Set<CloseListener>();

/** The shutdown of this process closes this listener before the database. */
export function closeBeforeDatabase(close: CloseListener): void {
  listeners.add(close);
}

export async function closeRequestListeners(): Promise<void> {
  await Promise.all([...listeners].map((close) => close()));
}

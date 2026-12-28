import { newRequestId } from '@/lib/sandbox/request-id';

export const PBL_ACTIVITY_INTERVAL_MS = 30_000;

/** New input supersedes a lost heartbeat. An idle retry must use its original key. */
export function createPblActivity(send: (key: string) => Promise<unknown>, changed: () => void) {
  let dirty = false,
    sending = false,
    nextReport = 0;
  let retryKey: string | undefined;
  const flush = async () => {
    if (sending || (!dirty && !retryKey) || Date.now() < nextReport) return;
    const key = dirty ? newRequestId() : retryKey!;
    dirty = false;
    sending = true;
    nextReport = Date.now() + PBL_ACTIVITY_INTERVAL_MS;
    try {
      // Even an empty or duplicate receipt acknowledges this input.
      await send(key);
      retryKey = undefined;
    } catch {
      retryKey = key;
    } finally {
      sending = false;
    }
  };
  return {
    mark() {
      dirty = true;
      changed();
      void flush();
    },
    flush,
  };
}

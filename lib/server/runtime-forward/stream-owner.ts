/** Ends a stream passed on to a browser once that browser is no longer who opened it. */
import { resolveRequestOwner } from '@/lib/server/identity/resolve';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { createLogger } from '@/lib/logger';

const log = createLogger('RuntimeForward');

export const STREAM_OWNER_CHECK_MS = 30_000;

/** Whether the request still resolves to `ownerId`; an error says nothing about it. */
async function stillOwnedBy(req: Request, ownerId: string): Promise<boolean> {
  try {
    // A request of its own: the resolution is memoized per request object.
    const outcome = await resolveRequestOwner(new Request(req.url, { headers: req.headers }));
    return outcome.ok && outcome.principal.ownerId === ownerId;
  } catch (error) {
    log.warn('Who an open stream belongs to could not be checked; it stays open:', error);
    return true;
  }
}

/**
 * `body` until the registered auth methods refuse the credentials `req` opened
 * it with, or resolve them to another owner. They are asked again
 * `checkMs` after each answer. Ending it also ends the
 * connection to the Runtime. The cookie of an anonymous owner does not expire
 * on the server, so nothing is asked about one.
 */
export function whileOwnedBy(
  { ownerId, kind }: OwnerPrincipal,
  req: Request,
  body: ReadableStream<Uint8Array>,
  checkMs = STREAM_OWNER_CHECK_MS,
): ReadableStream<Uint8Array> {
  if (kind === 'anonymous') return body;
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let open = true;
  const stop = () => {
    open = false;
    clearTimeout(timer);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const check = async () => {
        const same = await stillOwnedBy(req, ownerId);
        if (!open) return;
        if (same) return schedule();
        stop();
        controller.close();
        await reader.cancel().catch(() => {});
      };
      const schedule = () => {
        timer = setTimeout(() => void check(), checkMs);
      };
      schedule();
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!open) return;
        if (!done) return controller.enqueue(value);
        stop();
        controller.close();
      } catch (error) {
        if (!open) return;
        stop();
        controller.error(error);
      }
    },
    cancel(reason) {
      stop();
      return reader.cancel(reason);
    },
  });
}

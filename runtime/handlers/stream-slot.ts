import { refuse, type RuntimeRequestContext } from '@/runtime/server/handler';
import { acquireRunStreamSlot } from '@/lib/server/generation/run/sse';

/**
 * Take one of the owner's stream slots until the exchange is over, or answer
 * the refusal.
 */
export function takeStreamSlot({
  caller,
  signal,
}: Pick<RuntimeRequestContext, 'caller' | 'signal'>) {
  const release = acquireRunStreamSlot(caller.principal.ownerId);
  if (!release) {
    return refuse(429, 'TOO_MANY_STREAMS', 'Too many open streams; close one and try again', {
      'retry-after': '5',
    });
  }
  if (signal.aborted) release();
  else signal.addEventListener('abort', release, { once: true });
  return null;
}

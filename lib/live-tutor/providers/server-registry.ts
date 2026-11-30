import type { LiveTutorSessionResponse } from '../types';
import { googleLiveSessionProvider } from './google-live-server';
import type { LiveSessionProviderAdapter, LiveSessionResolutionContext } from './types';

const SERVER_LIVE_PROVIDERS: ReadonlyMap<string, LiveSessionProviderAdapter> = new Map([
  [googleLiveSessionProvider.providerId, googleLiveSessionProvider],
]);

/**
 * Delegates real-time session negotiation to a registered provider adapter when
 * one exists for the resolved provider; otherwise returns `null` so the caller
 * falls back to provider-neutral turn-based mode.
 */
export async function negotiateLiveSession(
  ctx: LiveSessionResolutionContext,
  signal?: AbortSignal,
): Promise<LiveTutorSessionResponse | null> {
  const adapter = SERVER_LIVE_PROVIDERS.get(ctx.providerId);
  if (!adapter) return null;
  return adapter.negotiate(ctx, signal);
}

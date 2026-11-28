/**
 * Live Camera Tutor Session API
 *
 * POST: Negotiates the best available real-time multimodal tutor transport for
 * the caller's configured classroom model by delegating to a registered
 * provider adapter (`lib/live-tutor/providers/server-registry.ts`), or falling
 * back to `{ mode: 'turn-based' }` so `/api/live-tutor/turn` handles any
 * provider neutrally.
 */
import { NextRequest } from 'next/server';
import { createLogger } from '@/lib/logger';
import { apiError, apiSuccess, modelAuthorizationResponse } from '@/lib/server/api-response';
import { resolveModelFromRequest } from '@/lib/server/resolve-model';
import { negotiateLiveSession } from '@/lib/live-tutor/providers/server-registry';
import type { LiveTutorSessionResponse } from '@/lib/live-tutor/types';

const log = createLogger('LiveTutorSession');

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const resolved = await resolveModelFromRequest(req, body, 'chat-adapter');
    const resolution = (
      resolved as {
        resolution?: { providerId?: string; providerSource?: string; proxy?: string };
      }
    ).resolution;

    const liveSession = await negotiateLiveSession(
      {
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        apiKey: resolved.apiKey,
        baseUrl: resolved.baseUrl,
        serverManaged: resolved.serverManaged,
        resolution,
      },
      req.signal,
    );

    if (liveSession) {
      return apiSuccess(liveSession);
    }

    const fallbackPayload: LiveTutorSessionResponse = {
      mode: 'turn-based',
      providerId: resolved.providerId,
      modelId: resolved.modelId,
    };
    return apiSuccess(fallbackPayload);
  } catch (error) {
    const authResp = modelAuthorizationResponse(error);
    if (authResp) return authResp;
    log.error('Live tutor session negotiation failed:', error);
    return apiError(
      'INTERNAL_ERROR',
      500,
      error instanceof Error ? error.message : 'Failed to negotiate live tutor session',
    );
  }
}

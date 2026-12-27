/**
 * The isolated render service (`render-service/`) is optional. Only it makes
 * videos, and the app offers them while it answers.
 */
import { VIDEO_SOURCE_VERSION } from '@/lib/video-export/source-version';
import { proxyFetch } from '@/lib/server/proxy-fetch';
import { createLogger } from '@/lib/logger';

const log = createLogger('RenderService');

export const RENDER_OWNER_HEADER = 'x-openmaic-render-owner';
export const RENDER_OWNER_BOUND_HEADER = 'x-openmaic-render-owner-bound';
const RENDER_OWNER_BOUND_VALUE = '1';

/** Headers the app asserts on every request to its private render service. */
export function renderServiceOwnerHeaders(ownerId: string): Record<string, string> {
  return { [RENDER_OWNER_HEADER]: ownerId };
}

/**
 * Defense in depth for job responses. The owner-bound route namespace prevents
 * legacy instances from executing job operations; this marker gates relaying
 * their responses. Only the UI capability probe uses the health marker.
 */
export function isRenderOwnerBoundResponse(response: Response): boolean {
  return response.headers.get(RENDER_OWNER_BOUND_HEADER) === RENDER_OWNER_BOUND_VALUE;
}

async function fetchRenderServiceHealth(url: string): Promise<Response> {
  return proxyFetch(`${url}/health`, {
    method: 'GET',
    signal: AbortSignal.timeout(3000),
  });
}

/** The configured base URL of the render service, or null when the capability is off. */
export function getRenderServiceUrl(): string | null {
  const raw = process.env.RENDER_SERVICE_URL?.trim();
  return raw ? raw.replace(/\/+$/, '') : null;
}

/** Whether the render service is configured (URL present — not a reachability check). */
export function isRenderServiceConfigured(): boolean {
  return getRenderServiceUrl() !== null;
}

/**
 * Resolve the render service base URL, or `{ error: 'not_configured' }`.
 *
 * `RENDER_SERVICE_URL` is operator-supplied deployment config, not user input,
 * so it is deliberately NOT run through the SSRF guard: the guard exists to stop
 * user-controlled URLs from reaching internal hosts, whereas this URL is
 * *meant* to point at an internal service (e.g. `http://render-service:9000`
 * on the compose network). Running the guard here would reject the intended
 * deployment unless the operator globally weakened SSRF via
 * `ALLOW_LOCAL_NETWORKS`, which we do not want to require.
 */
export function resolveRenderServiceUrl(): { url: string } | { error: 'not_configured' } {
  const url = getRenderServiceUrl();
  return url ? { url } : { error: 'not_configured' };
}

export interface RenderServiceCapability {
  enabled: boolean;
  /** It takes the course packages this app makes: videos can be exported. */
  video?: boolean;
  /** Omitted when a compatible service does not report admission state. */
  accepting?: boolean;
  interactiveRuntimeCheck?: boolean;
  interactiveRuntimeHostedLibraries?: boolean;
}

/**
 * Whether the configured render service is actually reachable and healthy.
 * Probes `GET /health` with a short timeout. Returns disabled (rather than
 * throwing) when unconfigured or unreachable, so the capability endpoint can
 * report a truthful enabled/disabled state and the UI degrades cleanly.
 */
export async function getRenderServiceCapability(): Promise<RenderServiceCapability> {
  const url = getRenderServiceUrl();
  if (!url) return { enabled: false };
  try {
    const res = await fetchRenderServiceHealth(url);
    if (!res.ok || !isRenderOwnerBoundResponse(res)) return { enabled: false };
    // Admission state is optional, but owner binding is mandatory. This keeps a
    // newer app from advertising an older, unscoped render service as usable.
    const body = (await res.json().catch(() => null)) as {
      sourceVersion?: unknown;
      accepting?: unknown;
      interactiveRuntimeCheck?: unknown;
      interactiveRuntimeHostedLibraries?: unknown;
    } | null;
    return {
      enabled: true,
      ...(body?.sourceVersion === VIDEO_SOURCE_VERSION ? { video: true } : {}),
      ...(typeof body?.accepting === 'boolean' ? { accepting: body.accepting } : {}),
      ...(body?.interactiveRuntimeCheck === true ? { interactiveRuntimeCheck: true } : {}),
      ...(body?.interactiveRuntimeHostedLibraries === true
        ? { interactiveRuntimeHostedLibraries: true }
        : {}),
    };
  } catch (error) {
    log.info('Render service health check failed:', error instanceof Error ? error.message : error);
    return { enabled: false };
  }
}

import { apiSuccess } from '@/lib/server/api-response';
import { queuedRenderCapability } from '@/lib/server/render-queue/routes';
import { getRenderServiceCapability } from '@/lib/server/render-service';

export const dynamic = 'force-dynamic';

/**
 * Report whether one-click MP4 export is available. "Available" means the
 * service is configured, healthy, and explicitly supports owner-bound jobs.
 * A configured-but-absent or older service reports disabled, so the menu shows
 * only "Download ZIP" instead of advertising an MP4 export that would fail.
 * A job waits in PostgreSQL while the service is busy, so `accepting` is about
 * room in that queue. Never leaks the service URL to the client.
 */
export async function GET() {
  const { enabled } = await getRenderServiceCapability();
  return apiSuccess(enabled ? await queuedRenderCapability() : { enabled: false });
}

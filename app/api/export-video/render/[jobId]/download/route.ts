import { type NextRequest } from 'next/server';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { downloadQueuedRender } from '@/lib/server/render-queue/routes';
import { withRenderOwnerResponseHeaders } from '@/lib/server/render-service';

export const dynamic = 'force-dynamic';

/** Stream the rendered MP4 back to the browser from the asset byte store. */
export async function GET(req: NextRequest, context: { params: Promise<{ jobId: string }> }) {
  return withRequestOwner(req, async ({ ownerId }, responseHeaders) =>
    withRenderOwnerResponseHeaders(
      await downloadQueuedRender((await context.params).jobId, ownerId),
      responseHeaders,
    ),
  );
}

import { type NextRequest } from 'next/server';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { cancelQueuedRender, readQueuedRender } from '@/lib/server/render-queue/routes';
import { withRenderOwnerResponseHeaders } from '@/lib/server/render-service';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ jobId: string }> };

/** A render job's status. Polled by the client while a render runs. */
export async function GET(req: NextRequest, context: Context) {
  return withRequestOwner(req, async ({ ownerId }, responseHeaders) =>
    withRenderOwnerResponseHeaders(
      await readQueuedRender((await context.params).jobId, ownerId),
      responseHeaders,
    ),
  );
}

/** Cancel a queued/running render job. */
export async function DELETE(req: NextRequest, context: Context) {
  return withRequestOwner(req, async ({ ownerId }, responseHeaders) =>
    withRenderOwnerResponseHeaders(
      await cancelQueuedRender((await context.params).jobId, ownerId),
      responseHeaders,
    ),
  );
}

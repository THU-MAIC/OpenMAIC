import { sandboxBody, sandboxPrincipalResponse } from '@/lib/server/sandbox/http';
import { sandboxInvalid } from '@/lib/sandbox/errors';
import { findStudyScene } from '@/lib/server/pbl-v3/study-scene';
import { SandboxService } from '@/lib/server/sandbox/service';

export const runtime = 'nodejs';

/** A coalesced user-input signal. Never allocates compute or advances teaching progress. */
export function POST(request: Request) {
  return sandboxPrincipalResponse(request, async (principal) => {
    const body = await sandboxBody(request);
    if (typeof body.stageId !== 'string' || typeof body.sceneId !== 'string')
      throw sandboxInvalid('A classroom and scene are required.');
    await SandboxService.forOwner(principal);
    const entry = await findStudyScene(principal, body.stageId, body.sceneId);
    const study = await entry?.findStudy();
    if (!entry || !study) return Response.json({ recorded: false });
    // Activity is control traffic; a long teaching tool must not hide a returning learner.
    await entry.store.recordActivity(study.id, principal.ownerId);
    return Response.json({ recorded: true });
  });
}

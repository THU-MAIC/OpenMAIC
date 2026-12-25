import { randomUUID } from 'node:crypto';
import { sandboxPrincipalResponse } from '@/lib/server/sandbox/http';
import { sandboxInvalid } from '@/lib/sandbox/errors';
import { requestLearningReport, learningReport } from '@/lib/server/pbl-v3/report';
import { authorizeStudy } from '@/lib/server/pbl-v3/study-access';
export const runtime = 'nodejs';
export async function GET(request: Request) {
  return sandboxPrincipalResponse(request, async (principal) => {
    const id = new URL(request.url).searchParams.get('id');
    if (!id) throw sandboxInvalid('A learning session is required.');
    await authorizeStudy(principal, id);
    return Response.json(await learningReport(principal, id));
  });
}

export async function POST(request: Request) {
  return sandboxPrincipalResponse(request, async (principal) => {
    const id = new URL(request.url).searchParams.get('id');
    if (!id) throw sandboxInvalid('A learning session is required.');
    const { report: submitted } = await requestLearningReport(
      principal,
      id,
      randomUUID(),
      request.signal,
    );
    const report = submitted ?? (await learningReport(principal, id));
    return Response.json(report, { status: report.analysis?.status === 'generating' ? 202 : 200 });
  });
}

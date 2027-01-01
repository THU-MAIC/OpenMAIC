import { newRequestId } from '@/lib/sandbox/request-id';
import type { LearningReport } from './report';
import { SandboxRequestError } from '@/components/sandbox/client';
import { studyClient } from '@/lib/pbl/study-client';

export class ReportResponseError extends Error {
  constructor(readonly pendingFinal = false) {
    super('PBL_REPORT_RESPONSE_UNAVAILABLE');
  }
}

// Requesting an analysis acknowledges the job only. Read its current status
// just as a learner reopening the report would.
export async function readProjectReport(
  id: string,
  signal: AbortSignal,
  generate = false,
): Promise<LearningReport> {
  let value: unknown;
  try {
    if (generate)
      await studyClient.requestPblReport({ id, idempotencyKey: newRequestId() }, { signal });
    value = await studyClient.getPblReport({ id }, { signal });
  } catch (error) {
    throw new ReportResponseError(
      error instanceof SandboxRequestError && error.reason === 'PBL_REPORT_PENDING',
    );
  }
  if (!value || typeof value !== 'object') throw new ReportResponseError();
  const report = value as Partial<LearningReport>;
  if (
    report.studyId !== id ||
    !report.project ||
    !Array.isArray(report.milestones) ||
    !Array.isArray(report.evidence) ||
    !Array.isArray(report.conversations) ||
    (report.analysis &&
      (!['not_generated', 'generating', 'ready', 'failed'].includes(report.analysis.status) ||
        !Array.isArray(report.analysis.findings)))
  )
    throw new ReportResponseError();
  return report as LearningReport;
}

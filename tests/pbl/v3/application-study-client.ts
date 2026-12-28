import type { PblApplicationOpenInput, RequestOptions } from '@/runtime/contract/generated/sdk';

// Keep preview scenarios expressed as one ordered series of application
// operations, including the actual key, source fence and cancellation signal.
export function applicationStudyClient(record: (...args: unknown[]) => unknown) {
  const operation =
    (action: string) =>
    async ({ id, idempotencyKey, body }: PblApplicationOpenInput, options: RequestOptions) => ({
      result: await record(
        action,
        { ...body, action, studyId: id, id: idempotencyKey },
        options.signal,
      ),
    });
  return {
    pblApplicationOpen: operation('open'),
    pblApplicationRestart: operation('restart'),
    pblApplicationStatus: operation('status'),
    pblApplicationRenew: operation('renew'),
    pblApplicationFrontend: operation('frontend'),
  };
}

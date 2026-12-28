import type { LearningView } from '@/lib/pbl/v3/types';

/** Observe a learner action at the SDK's HTTP boundary. */
export function studyCommand(url: RequestInfo | URL, init: RequestInit) {
  return {
    ...JSON.parse(String(init.body)),
    id: new Headers(init.headers).get('idempotency-key')!,
    type: String(url).split('/').at(-1)!,
  };
}

export function studyReceipt(view: LearningView, init: RequestInit, result?: unknown) {
  return Response.json(
    {
      idempotencyKey: new Headers(init.headers).get('idempotency-key'),
      resource: { type: 'pbl_study', id: view.id },
      duplicate: false,
      seq: view.revision,
      result,
    },
    { status: 202 },
  );
}

export function studySnapshot(view: LearningView) {
  return Response.json({ view, seq: view.revision });
}

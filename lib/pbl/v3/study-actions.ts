import type { PblStudyReceipt } from '@/runtime/contract/generated/sdk';
import { readStudy, studyClient } from '@/lib/pbl/study-client';
import type { ReplyDisplayCursor } from './conversation';
import type { TeachingTurnReference } from './types';

export interface StudyAction {
  studyId: string;
  id: string;
  revision: number;
  uiLocale: string;
  type:
    | 'prepare'
    | 'begin'
    | 'chat'
    | 'cancel'
    | 'retry'
    | 'checkpoint'
    | 'decide'
    | 'quiz'
    | 'compile'
    | 'evaluate'
    | 'repair'
    | 'next';
  payload: {
    expectedTurn?: TeachingTurnReference;
    displayCursor?: ReplyDisplayCursor | null;
    resumeOpening?: true;
    evaluationId?: string;
    text?: string;
    answers?: number[];
    decisionId?: string;
    chosen?: string;
    rationale?: string;
    expectedHash?: string;
  };
}

// A retry sends the original key, revision and learner input. Only the stage
// controller may update a refused decision after observing the opening.
function submit(action: StudyAction, signal?: AbortSignal): Promise<PblStudyReceipt> {
  const { studyId: id, id: idempotencyKey, revision, uiLocale, payload } = action;
  const body = { revision, uiLocale, ...payload };
  const input = { id, idempotencyKey, body };
  const options = { signal };
  switch (action.type) {
    case 'prepare':
      return studyClient.preparePblStudy(input, options);
    case 'begin':
      return studyClient.beginPblStudy(input, options);
    case 'cancel':
      return studyClient.cancelPblStudy(input, options);
    case 'retry':
      return studyClient.retryPblStudy(input, options);
    case 'chat':
      return studyClient.chatPblStudy(
        { ...input, body: { ...body, text: payload.text! } },
        options,
      );
    case 'decide':
      return studyClient.decidePblStudy(
        { ...input, body: { ...body, decisionId: payload.decisionId!, chosen: payload.chosen! } },
        options,
      );
    case 'quiz':
      return studyClient.quizPblStudy(
        { ...input, body: { ...body, answers: payload.answers! } },
        options,
      );
    case 'next':
      return studyClient.nextPblStudy(input, options);
    case 'compile':
      return studyClient.compilePblStudy(input, options);
    case 'evaluate':
      return studyClient.evaluatePblStudy(input, options);
    case 'repair':
      return studyClient.repairPblStudy(
        { ...input, body: { ...body, evaluationId: payload.evaluationId! } },
        options,
      );
    case 'checkpoint':
      return studyClient.checkpointPblStudy(input, options);
  }
}

export async function sendStudyAction(request: StudyAction, signal?: AbortSignal) {
  const receipt = await submit(request, signal);
  return { result: receipt.result, view: await readStudy(request.studyId, signal) };
}

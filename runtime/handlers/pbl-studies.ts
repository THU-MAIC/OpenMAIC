import { HostRefusedError } from '@/lib/server/generation-run-hooks/admission';
import { GuidedActionError, type GuidedAction } from '@/lib/server/guided-study/teaching';
import { GuidedHistoryConflict, GuidedStudyConflict } from '@/lib/server/guided-study/store';
import {
  actOnGuided,
  guidedFrames,
  guidedOverview,
  guidedSnapshot,
  readGuided,
  tryOpenGuided,
} from '@/lib/server/guided-study/service';
import { InvalidEngineTransitionError } from '@/lib/pbl/v3/domain/orchestration/transition';
import { SandboxError } from '@/lib/sandbox/errors';
import { publicProjects } from '@/lib/server/pbl-v3/catalog';
import { conversationPage } from '@/lib/server/pbl-v3/conversation-page';
import { learningFrames, studySnapshot } from '@/lib/server/pbl-v3/event-stream';
import { learningView } from '@/lib/server/pbl-v3/runtime';
import { authorizeStudy } from '@/lib/server/pbl-v3/study-access';
import {
  completeOnboardingOnce,
  createSample,
  openStudyOnce,
  projectOverview,
  readStudyBoard,
  readStudyFile,
  recordActivityOnce,
  resetStudyOnce,
  submitStudyAction,
} from '@/lib/server/pbl-v3/study-service';
import { hostErrorCode, type OperationId } from '@/runtime/contract';
import {
  json,
  refuse,
  type ErrorResult,
  type HandlerTable,
  type OperationHandler,
  type RuntimeRequestContext,
} from '@/runtime/server/handler';

import { headersOf, requestHeaders } from './hook-headers';
import { ownerCommand } from './owner-command';
import { takeStreamSlot } from './stream-slot';

export function pblRefusal(error: unknown): ErrorResult | undefined {
  if (error instanceof HostRefusedError)
    return refuse(error.status, hostErrorCode(error.code), error.message, headersOf(error.headers));
  if (error instanceof GuidedHistoryConflict)
    return refuse(
      409,
      'PBL_HISTORY_CONFLICT',
      'The original course progress needs reconciliation.',
    );
  if (error instanceof GuidedStudyConflict || error instanceof GuidedActionError)
    return refuse(
      409,
      'INVALID_ENGINE_TRANSITION',
      'Check the latest study progress before continuing.',
    );
  if (error instanceof SandboxError) {
    const refusal = refuse(error.status, error.code, error.message);
    if (error.reason) refusal.error.reason = error.reason;
    return refusal;
  }
  if (error instanceof InvalidEngineTransitionError) return refuse(409, error.code, error.message);
}

export function pblRead<Id extends OperationId>(read: OperationHandler<Id>): OperationHandler<Id> {
  return async (context) => {
    try {
      return await read(context);
    } catch (error) {
      const refusal = pblRefusal(error);
      if (!refusal) throw error;
      return refusal;
    }
  };
}

// The request key is the existing study command id, including across a switch
// between the Web client and Runtime. Keep the original command field order
// when comparing a pre-migration receipt.
function action(type: string) {
  return async ({
    caller,
    params,
    body,
    idempotencyKey: key,
  }: Pick<
    RuntimeRequestContext<'preparePblStudy'>,
    'caller' | 'params' | 'idempotencyKey' | 'body'
  >) => {
    const { revision, uiLocale, ...payload } = body;
    let result: unknown;
    const receipt = await ownerCommand(
      'pbl_study',
      key,
      async () => {
        const accepted = await submitStudyAction(caller.principal, params.id!, {
          id: key,
          revision,
          type,
          uiLocale,
          ...payload,
        });
        result = accepted.result;
        return accepted.receipt;
      },
      pblRefusal,
    );
    if (receipt.kind === 'error') return receipt;
    if (
      result &&
      typeof result === 'object' &&
      'alreadyStarted' in result &&
      result.alreadyStarted === true
    )
      return { ...receipt, body: { ...receipt.body, result: { alreadyStarted: true } } };
    if (result && typeof result === 'object' && 'stale' in result && result.stale === true)
      return { ...receipt, body: { ...receipt.body, result: { stale: true } } };
    return receipt;
  };
}

type GuidedOperation =
  | 'launchPblStudy'
  | 'messagePblStudy'
  | 'submitPblStudy'
  | 'confirmPblTask'
  | 'continuePblMilestone'
  | 'enterPblScenario'
  | 'finishPblAct'
  | 'restartPblProject'
  | 'resumePblStep';

function guidedCommand<Id extends GuidedOperation>(
  map: (body: RuntimeRequestContext<Id>['body']) => GuidedAction | { action: 'resume' },
) {
  return ({
    caller,
    params,
    idempotencyKey,
    headers,
    body,
  }: Pick<
    RuntimeRequestContext<'launchPblStudy'>,
    'caller' | 'params' | 'idempotencyKey' | 'headers'
  > & {
    body: RuntimeRequestContext<Id>['body'] & { revision: number };
  }) =>
    ownerCommand(
      'pbl_study',
      idempotencyKey,
      () =>
        actOnGuided(
          caller.principal,
          params.id!,
          idempotencyKey,
          body.revision,
          map(body),
          requestHeaders(headers),
        ),
      pblRefusal,
    );
}

export const pblStudyHandlers = {
  launchPblStudy: guidedCommand<'launchPblStudy'>(({ uiLocale }) => ({
    action: 'launch',
    uiLocale,
  })),
  messagePblStudy: guidedCommand<'messagePblStudy'>(({ microtaskId, text, uiLocale }) => ({
    action: 'message',
    microtaskId,
    text,
    uiLocale,
  })),
  submitPblStudy: guidedCommand<'submitPblStudy'>(({ revision: _, ...input }) => ({
    action: 'submit',
    ...input,
  })),
  confirmPblTask: guidedCommand<'confirmPblTask'>(() => ({ action: 'complete_pending_task' })),
  continuePblMilestone: guidedCommand<'continuePblMilestone'>(() => ({
    action: 'continue_handover',
  })),
  enterPblScenario: guidedCommand<'enterPblScenario'>(() => ({ action: 'enter_scenario' })),
  finishPblAct: guidedCommand<'finishPblAct'>(() => ({ action: 'complete_act' })),
  restartPblProject: guidedCommand<'restartPblProject'>(() => ({ action: 'reset' })),
  resumePblStep: guidedCommand<'resumePblStep'>(() => ({ action: 'resume' })),
  listPblSamples: pblRead<'listPblSamples'>(async () => json(200, { samples: publicProjects() })),
  createPblSample: async ({ caller, body, idempotencyKey: key }) =>
    ownerCommand(
      'course',
      key,
      () => createSample(caller.principal, body.id, body.project, key),
      pblRefusal,
    ),
  getPblProject: pblRead<'getPblProject'>(async ({ caller, query: { courseId, sceneId } }) => {
    const project =
      (await guidedOverview(caller.principal, courseId, sceneId)) ??
      (await projectOverview(caller.principal, courseId, sceneId));
    return json(200, { ...project, hero: { ...project.hero, gains: project.hero.gains?.slice() } });
  }),
  openPblStudy: async ({ caller, body, idempotencyKey: key }) =>
    ownerCommand(
      'pbl_study',
      key,
      async () =>
        (await tryOpenGuided(caller.principal, body.courseId, body.sceneId, key)) ??
        openStudyOnce(caller.principal, body.courseId, body.sceneId, key),
      pblRefusal,
    ),
  completePblOnboarding: async ({ caller, params, idempotencyKey: key }) =>
    ownerCommand(
      'pbl_study',
      key,
      () => completeOnboardingOnce(caller.principal, params.id!, key),
      pblRefusal,
    ),
  async recordPblActivity({ caller, body, idempotencyKey: key }) {
    let result: { recorded: boolean } | undefined;
    const receipt = await ownerCommand(
      'course',
      key,
      async () => {
        const accepted = await recordActivityOnce(caller.principal, body, key);
        result = accepted.result;
        return accepted.receipt;
      },
      pblRefusal,
    );
    if (receipt.kind === 'error') return receipt;
    return json<'recordPblActivity'>(202, { ...receipt.body, result });
  },
  getPblStudy: pblRead<'getPblStudy'>(async ({ caller, params }) => {
    const id = params.id!;
    const guided = await readGuided(caller.principal, id);
    if (guided) return json(200, guidedSnapshot(guided));
    await authorizeStudy(caller.principal, id);
    const view = await learningView(caller.principal, id, { passive: true, checkHealth: true });
    return json(200, studySnapshot(view));
  }),
  streamPblStudyEvents: pblRead<'streamPblStudyEvents'>(async (context) => {
    const { caller, params, signal } = context;
    const id = params.id!;
    const guided = await readGuided(caller.principal, id);
    if (!guided) await authorizeStudy(caller.principal, id);
    const refusal = takeStreamSlot(context);
    if (refusal) return refusal;
    return {
      kind: 'stream',
      frames: guided
        ? guidedFrames(caller.principal, guided, signal)
        : learningFrames(caller.principal, id, signal),
    };
  }),
  getPblHistory: pblRead<'getPblHistory'>(async ({ caller, params, query }) => {
    const id = params.id!;
    await authorizeStudy(caller.principal, id);
    const search = new URLSearchParams({
      id,
      sessionId: query.sessionId,
      through: String(query.through),
    });
    if (query.before !== undefined) search.set('before', String(query.before));
    return json(200, await conversationPage(caller.principal, search));
  }),
  getPblBoard: pblRead<'getPblBoard'>(async ({ caller, params, query }) => {
    const id = params.id!;
    await authorizeStudy(caller.principal, id);
    const board = await readStudyBoard(caller.principal, id, query.boardSession, query.seq);
    return json(200, { ...board, whiteboard: board.whiteboard ? { ...board.whiteboard } : null });
  }),
  getPblFile: pblRead<'getPblFile'>(async ({ caller, params, query }) => {
    const id = params.id!;
    await authorizeStudy(caller.principal, id);
    return json(200, await readStudyFile(caller.principal, id, query.path));
  }),
  resetPblStudy: async ({ caller, params, idempotencyKey: key }) =>
    ownerCommand(
      'pbl_study',
      key,
      () => resetStudyOnce(caller.principal, params.id!, key),
      pblRefusal,
    ),
  preparePblStudy: action('prepare'),
  beginPblStudy: action('begin'),
  chatPblStudy: action('chat'),
  cancelPblStudy: action('cancel'),
  retryPblStudy: action('retry'),
  savePblStudy: action('save'),
  checkpointPblStudy: action('checkpoint'),
  decidePblStudy: action('decide'),
  quizPblStudy: action('quiz'),
  compilePblStudy: action('compile'),
  evaluatePblStudy: action('evaluate'),
  repairPblStudy: action('repair'),
  nextPblStudy: action('next'),
} satisfies HandlerTable;

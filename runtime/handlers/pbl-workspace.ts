import { Value } from 'typebox/value';

import { LearningStore } from '@/lib/server/pbl-v3/store';
import { authorizeStudy } from '@/lib/server/pbl-v3/study-access';
import { applyStudyCommand, type StudyAdmission } from '@/lib/server/pbl-v3/commands';
import { applicationRequest, observeApplicationLaunch } from '@/lib/server/pbl-v3/application';
import {
  resumeStudyStop,
  workbenchCommand,
  workbenchTerminal,
  workbenchView,
} from '@/lib/server/pbl-v3/workbench';
import { operations, type OperationId } from '@/runtime/contract';
import { readFrames } from '@/runtime/contract/generated/sdk';
import {
  json,
  refuse,
  type HandlerTable,
  type OperationAnswer,
  type OperationFrame,
  type OperationHandler,
  type RuntimeRequestContext,
} from '@/runtime/server/handler';

import { ownerCommand } from './owner-command';
import { pblRead, pblRefusal } from './pbl-studies';
import { takeStreamSlot } from './stream-slot';

const getPblWorkspace = pblRead<'getPblWorkspace'>(async ({ caller, params }) => {
  const id = params.id!;
  await authorizeStudy(caller.principal, id);
  return json(200, await workbenchView(caller.principal, id, { passive: true }));
});

// PTY output is live only. Cancelling the consumer also cancels the provider reader.
async function* terminalFrames(stream: ReadableStream<Uint8Array>) {
  for await (const frame of readFrames<OperationFrame<'streamPblTerminal'>>(new Response(stream))) {
    if (!Value.Check(operations.streamPblTerminal.response.frame, frame)) return;
    yield { frame };
  }
}

const streamPblTerminal = pblRead<'streamPblTerminal'>(async (context) => {
  const { caller, params, query, signal } = context;
  if (context.afterSeq) return refuse(400, 'INVALID_REQUEST', 'Terminal output cannot be replayed');
  const id = params.id!;
  await authorizeStudy(caller.principal, id);
  const refusal = takeStreamSlot(context);
  if (refusal) return refusal;
  const stream = await workbenchTerminal(
    caller.principal,
    id,
    query.environmentId,
    query.terminalId,
    signal,
  );
  return { kind: 'stream', frames: terminalFrames(stream) };
});

type Interaction = Extract<OperationId, `pblWorkspace${string}` | `pblApplication${string}`>;

type InteractionRequest = Pick<
  RuntimeRequestContext<'pblWorkspaceCreate'>,
  'caller' | 'params' | 'idempotencyKey' | 'headers'
> & {
  body: {
    revision: number;
    environmentId: string;
    epoch?: number;
    sourceSequence?: string;
    runId?: string;
  };
};

function interaction<Id extends Interaction>(
  surface: 'workspace' | 'application',
  action: string,
): (request: InteractionRequest) => ReturnType<OperationHandler<Id>> {
  return async ({ caller: { principal }, params, body, headers, idempotencyKey: key }) => {
    const id = params.id!;
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(key))
      return refuse(400, 'INVALID_REQUEST', 'Use a UUID as the workspace request key');
    let result: unknown;
    const receipt = await ownerCommand(
      'pbl_study',
      key,
      async () => {
        const { stageId, environmentId } = await authorizeStudy(principal, id);
        const store = await LearningStore.open(principal);
        const admission: StudyAdmission = {
          principal,
          courseId: stageId,
          command: {
            type: 'pbl_study',
            action: `${surface}.${action}`,
            target: id,
            key,
            request: body,
          },
        };
        const applied = await applyStudyCommand(store, admission, () => {
          if (surface === 'application') {
            const { sourceSequence, ...input } = body;
            return applicationRequest(
              principal,
              { ...input, id: key, studyId: id, action },
              sourceSequence,
              headers.origin,
              admission,
            );
          }
          // Match the browser's existing workbench command field order for legacy receipts.
          const { revision, environmentId, epoch, ...payload } = body;
          return workbenchCommand(
            principal,
            id,
            { id: key, revision, environmentId, epoch, action, ...payload },
            admission,
          );
        });
        if (
          applied.receipt.duplicate &&
          action === 'stop' &&
          environmentId === body.environmentId
        ) {
          await resumeStudyStop(store, admission, id, body);
        } else if (
          applied.receipt.duplicate &&
          surface === 'application' &&
          (action === 'open' || action === 'restart') &&
          body.epoch !== undefined
        ) {
          result = await observeApplicationLaunch(principal, store, {
            ...body,
            epoch: body.epoch,
            pageOrigin: headers.origin,
            id: key,
            studyId: id,
            action,
          });
        } else result = applied.result;
        return applied.receipt;
      },
      pblRefusal,
    );
    if (receipt.kind === 'error') return receipt;
    return json<Id>(202, { ...receipt.body, result } as OperationAnswer<Id>);
  };
}

export const pblWorkspaceHandlers = {
  getPblWorkspace,
  streamPblTerminal,
  pblWorkspaceCreate: interaction('workspace', 'create'),
  pblWorkspaceDelete: interaction('workspace', 'delete'),
  pblWorkspaceRename: interaction('workspace', 'rename'),
  pblWorkspaceRun: interaction('workspace', 'run'),
  pblWorkspaceTerminal: interaction('workspace', 'terminal'),
  pblWorkspaceInput: interaction('workspace', 'input'),
  pblWorkspaceStop: interaction('workspace', 'stop'),
  pblApplicationOpen: interaction('application', 'open'),
  pblApplicationRestart: interaction('application', 'restart'),
  pblApplicationStatus: interaction('application', 'status'),
  pblApplicationStop: interaction('application', 'stop'),
  pblApplicationFrontend: interaction('application', 'frontend'),
  pblApplicationRenew: interaction('application', 'renew'),
} satisfies HandlerTable;

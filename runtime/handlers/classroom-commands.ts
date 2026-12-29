import { createHash } from 'node:crypto';
import { createLogger } from '@/lib/logger';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { isQueryableStageId } from '@/lib/persistence/runtime-tombstone-guard';
import { classroomScope } from '@/lib/server/native-chat/admission';
import { PublicationConflict } from '@/lib/server/native-chat/publication-board';
import { publishWhiteboardEdit } from '@/lib/server/native-chat/publish-whiteboard';
import { readWhiteboardFrame } from '@/lib/server/native-chat/whiteboard-frame';
import type { createClassroomHost } from '@/lib/server/native-chat/classroom-host';
import { executionFailure } from '@/lib/server/native-chat/execution-failure';
import { NativeRecordTooLarge, TurnConflict, Unavailable } from '@/lib/server/native-chat/turn-log';
import type { ClassroomChatPosition, ResumeClassroomChatBody } from '@/runtime/contract';
import {
  json,
  refuse,
  type HandlerTable,
  type RuntimeRequestContext,
} from '@/runtime/server/handler';
import { commonRefusal, notFound, ownerCommand, unstorable } from './owner-command';

const log = createLogger('ClassroomCommands');

type Host = ReturnType<typeof createClassroomHost>;
type Submission = Parameters<Host['submit']>;
type Command = Submission[2];
type Write =
  | 'startClassroomChat'
  | 'askClassroomChat'
  | 'progressClassroomChat'
  | 'stopClassroomChat'
  | 'publishClassroomWhiteboard'
  | 'resumeClassroomChat';

function refusal(error: unknown) {
  if (error instanceof TurnConflict) {
    const result = refuse(409, 'RUN_STATE_CONFLICT', 'Classroom state or selection changed');
    if (error instanceof PublicationConflict) result.error.reason = error.reason;
    return result;
  }
  if (error instanceof Unavailable) return notFound();
  if (error instanceof NativeRecordTooLarge)
    return refuse(413, 'INVALID_REQUEST', 'Classroom command record too large');
  const known = commonRefusal(error);
  if (known) return known;
  // An access check or model provider may throw sensitive details, even after commit.
  // Keep the original key for retries and never forward the underlying error.
  log.warn('Classroom command failed', executionFailure(undefined, error));
  return refuse(503, 'RUNTIME_UNAVAILABLE', 'Classroom unavailable');
}

function identity({ caller, body, idempotencyKey }: RuntimeRequestContext<Write>) {
  const controllerId = createHash('sha256')
    .update(caller.principal.ownerId + '\0' + body.controllerToken)
    .digest('base64url');
  return { controllerId, commandId: idempotencyKey };
}

// Public sequences start at one. The native receipt is already one-based.
function expected({ turnSeq, controlSeq }: ResumeClassroomChatBody) {
  return { turnSeq: turnSeq - 1, controlSeq: controlSeq - 1 };
}

function cutoff(position: ClassroomChatPosition | null) {
  return position && { ...position, seq: position.seq - 1 };
}

// Construct once per listener with trusted execution options. Neither HTTP
// cancellation nor a reader's cached access grant belongs to a submission.
export function classroomCommands(host: Host, options: Submission[3]) {
  async function submit(context: RuntimeRequestContext<Write>, command: Command) {
    const input =
      'start' in command
        ? command.start
        : command.control.type === 'replace'
          ? command.control
          : undefined;
    const selection = input?.selection;
    const agents = selection?.agents.map(({ id }) => id) ?? [];
    if (new Set(agents).size !== agents.length)
      return refuse(400, 'INVALID_REQUEST', 'Agent IDs must be unique across sources');
    const { body } = context;
    if ('turnSeq' in body) {
      const p = 'position' in body && body.position;
      const values = [body.turnSeq, body.controlSeq, ...(p ? Object.values(p) : [])];
      if (!values.every(Number.isSafeInteger))
        return refuse(400, 'INVALID_REQUEST', 'Expected safe integer sequences and positions');
    }
    const bad = unstorable(
      'start' in command ? command.start.stageId : command.instanceId,
      input?.question,
      selection?.sceneId,
      selection?.discussionActionId,
      selection?.language,
      ...agents,
    );
    if (bad) return bad;
    return ownerCommand(
      'classroom_chat',
      context.idempotencyKey,
      async () => {
        const provider = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
        return host.submit(provider, context.caller.principal, command, options);
      },
      refusal,
    );
  }

  return {
    async publishClassroomWhiteboard(context) {
      const { caller, params, body, idempotencyKey } = context;
      const { seq, event } = body.source;
      if (![body.turnSeq, body.controlSeq, seq, event].every(Number.isSafeInteger))
        return refuse(400, 'INVALID_REQUEST', 'Expected safe integer sequences and positions');
      const bad = unstorable(params.id);
      if (bad) return bad;
      return ownerCommand(
        'classroom_chat',
        idempotencyKey,
        async () => {
          const provider = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
          const scope = await classroomScope(provider, caller.principal.ownerId, params.id);
          return publishWhiteboardEdit(provider, caller.principal, {
            ...scope,
            ...identity(context),
            ...expected(body),
            seq: seq - 1,
            event,
          });
        },
        refusal,
      );
    },
    async getClassroomWhiteboardFrame({ params, caller }) {
      const frameSeq = Number(params.frameSeq);
      if (!Number.isSafeInteger(frameSeq) || !isQueryableStageId(params.id)) return notFound();
      try {
        const provider = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
        const scope = await classroomScope(provider, caller.principal.ownerId, params.id);
        return json(
          200,
          await readWhiteboardFrame(provider, caller.principal, { ...scope, frameSeq }),
        );
      } catch (error) {
        return refusal(error);
      }
    },
    startClassroomChat(context) {
      const { body } = context;
      return submit(context, {
        start: {
          ...identity(context),
          stageId: body.courseId,
          question: body.kind === 'discussion' ? '' : body.question,
          selection: body.selection,
        },
      });
    },
    askClassroomChat(context) {
      const { body } = context;
      return submit(context, {
        instanceId: context.params.id!,
        control: {
          ...identity(context),
          ...expected(body),
          type: 'replace',
          position: cutoff(body.position),
          question: body.question,
          selection: body.selection,
        },
      });
    },
    progressClassroomChat(context) {
      return submit(context, {
        instanceId: context.params.id!,
        control: {
          ...identity(context),
          ...expected(context.body),
          type: 'progress',
          ...(context.body.frame && { frame: context.body.frame }),
          position: cutoff(context.body.position),
        },
      });
    },
    stopClassroomChat(context) {
      return submit(context, {
        instanceId: context.params.id!,
        control: {
          ...identity(context),
          ...expected(context.body),
          type: 'stop',
          position: cutoff(context.body.position),
        },
      });
    },
    resumeClassroomChat(context) {
      return submit(context, {
        instanceId: context.params.id!,
        control: {
          ...identity(context),
          ...expected(context.body),
          type: 'continue',
        },
      });
    },
  } satisfies Pick<HandlerTable, Write | 'getClassroomWhiteboardFrame'>;
}

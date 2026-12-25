import { createHash } from 'node:crypto';
import { createLogger } from '@/lib/logger';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  ClassroomCapacityError,
  type createClassroomHost,
} from '@/lib/server/native-chat/classroom-host';
import { executionFailure } from '@/lib/server/native-chat/execution-failure';
import { NativeRecordTooLarge, TurnConflict, Unavailable } from '@/lib/server/native-chat/turn-log';
import type { ClassroomChatPosition, ResumeClassroomChatBody } from '@/runtime/contract';
import { refuse, type HandlerTable, type RuntimeRequestContext } from '@/runtime/server/handler';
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
  | 'resumeClassroomChat';

function refusal(error: unknown) {
  if (error instanceof TurnConflict)
    return refuse(409, 'RUN_STATE_CONFLICT', 'Classroom state or selection changed');
  if (error instanceof Unavailable) return notFound();
  if (error instanceof NativeRecordTooLarge)
    return refuse(413, 'INVALID_REQUEST', 'Classroom command record too large');
  if (error instanceof ClassroomCapacityError)
    return refuse(429, 'ACTIVE_RUN_LIMIT', 'No classroom capacity', { 'retry-after': '2' });
  const known = commonRefusal(error);
  if (known) return known;
  // A library or model provider may throw sensitive details, even after commit.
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
  } satisfies Pick<HandlerTable, Write>;
}

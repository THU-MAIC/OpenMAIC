/** The command on the classroom of a course: `class ask`. */
import { randomBytes } from 'node:crypto';

import type {
  ClassroomChatFragment,
  ClassroomChatSnapshot,
  ClassroomChatStreamFrame,
  CommandReceipt,
  CourseSnapshot,
} from '../runtime/contract/generated/sdk';

import { send, usage, type Command, type Values } from './command';
import { CliError, EXIT } from './errors';
import type { FollowContext } from './follow';
import { idArgument } from './library';
import { plain, prose } from './output';

/**
 * Who answers: the built-in teacher every course can have. The contract does
 * not say which agents a course has of its own.
 */
const TEACHER = { source: 'builtin' as const, id: 'default-1' };
const speakerName = (agentId: string) => (agentId === TEACHER.id ? 'AI teacher' : plain(agentId));

/** The page `--page` names, by its id or its number in `courses show`; else the first. */
function pageOf({ id, scenes }: CourseSnapshot, { page }: Values): string {
  const first = scenes[0];
  if (!first) throw new CliError(EXIT.refused, 'The course has no page yet to ask about.');
  if (page === undefined) return first.id;
  const named =
    scenes.find((scene) => scene.id === page) ??
    (/^\d+$/.test(String(page)) ? scenes[Number(page) - 1] : undefined);
  if (named) return named.id;
  throw new CliError(
    EXIT.usage,
    `The course has no page ${plain(page)}\nSee its pages with: openmaic courses show ${idArgument(id)}`,
  );
}

const isAfter = (a: ClassroomChatFragment, b: ClassroomChatFragment) =>
  a.seq > b.seq || (a.seq === b.seq && a.event > b.event);

/**
 * Prints the answer the receipt is for until it is complete, across
 * disconnects and restarts of the runtime. Ctrl-C stops the answer.
 * Answers the exit code.
 */
async function followAnswer(
  { connection, out, signal }: FollowContext,
  { resource: { id }, seq: turnSeq }: CommandReceipt,
  controllerToken: string,
): Promise<number> {
  let controlSeq = turnSeq;
  let status: ClassroomChatSnapshot['status'] = 'running';
  let live = false;
  /** The last piece of the answer that was printed. */
  let last: ClassroomChatFragment | undefined;

  const show = (fragments: ClassroomChatFragment[]) => {
    for (const fragment of fragments) {
      if (last && !isAfter(fragment, last)) continue;
      if (fragment.messageId !== last?.messageId) {
        out.endLine();
        out.piece(`${last ? '\n' : ''}${speakerName(fragment.agentId)}: `);
      }
      out.piece(prose(fragment.text));
      last = fragment;
    }
  };
  const readSnapshot = () =>
    connection.request((client, options) => client.getClassroomChatSnapshot({ id }, options));

  try {
    for await (const frame of connection.frames<ClassroomChatStreamFrame>(
      (client, afterSeq, options) => client.streamClassroomChatEvents({ id, afterSeq }, options),
      turnSeq - 1,
    )) {
      if (frame.type === 'caught_up') {
        live = true;
      } else if (frame.type === 'resync') {
        const snapshot = await readSnapshot();
        if (out.json) {
          out.result(frame, '');
          out.result({ type: 'snapshot', snapshot }, '');
        }
        show(snapshot.fragments);
        ({ controlSeq, status } = snapshot);
      } else {
        if (out.json) out.result(frame, '');
        controlSeq = frame.controlSeq;
        if (frame.type === 'turn') {
          show(frame.fragments);
          status = frame.status;
        } else if (frame.turnSeq !== turnSeq) {
          // Another client of this owner asked the next question.
          status = 'stopped';
          break;
        }
      }
      // An older state in the backlog says nothing about now.
      if (live && status !== 'running') break;
    }
    out.endLine();
    if (out.json) out.result({ type: 'snapshot', snapshot: await readSnapshot() }, '');
  } catch (error) {
    if (signal.aborted) {
      const position = last ? { seq: last.seq, event: last.event, offset: last.text.length } : null;
      const body = { turnSeq, controlSeq, controllerToken, position };
      const stopped = await send(
        connection.afterInterrupt(),
        { id, body },
        (client, command, options) => client.stopClassroomChat(command, options),
      ).then(
        () => true,
        () => false,
      );
      out.notice(
        stopped
          ? 'Stopped the answer.'
          : 'Stopped following only: the answer could not be stopped, and may go on.',
      );
      return EXIT.interrupted;
    }
    if (error instanceof CliError) {
      throw new CliError(
        error.exitCode,
        `${error.message}\nThe question was asked, but its answer is not followed any more.`,
      );
    }
    throw error;
  }

  if (status === 'generated' && last) return EXIT.ok;
  out.notice(
    {
      generated: 'The classroom gave no answer. Ask again.',
      stopped: 'The answer was stopped by another client.',
      interrupted:
        'The answer was interrupted before its end. Ask again; if it keeps failing, the log of the runtime says why.',
      running: '',
    }[status],
  );
  return EXIT.unfinished;
}

export const CLASSROOM_COMMANDS: Record<string, Command> = {
  'class ask': {
    resource: 'classroom-chat',
    arguments: ['<course-id>', '<question>'],
    options: { page: { type: 'string' } },
    async run(context, [courseId = '', question = ''], values) {
      const { connection, out } = context;
      if (!question.trim()) throw usage('The question is empty');
      const course = await connection.request(
        (client, options) => client.getCourseSnapshot({ id: courseId }, options),
        'course',
      );
      const controllerToken = randomBytes(32).toString('base64url');
      const body = {
        courseId,
        controllerToken,
        kind: 'question' as const,
        question,
        selection: { sceneId: pageOf(course, values), agents: [TEACHER] },
      };
      const receipt = await send(connection, { body }, (client, command, options) =>
        client.startClassroomChat(command, options),
      );
      if (out.json) out.result(receipt, '');
      return followAnswer(context, receipt, controllerToken);
    },
  },
};

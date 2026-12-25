/** The commands on the owner's conversations with the agent: `sessions`. */
import type {
  CommandReceipt,
  SessionListItem,
  SessionSnapshot,
  SessionStreamFrame,
} from '../runtime/contract/generated/sdk';

import { send, usage, wholeNumber, type Command, type Context, type Values } from './command';
import type { RuntimeConnection } from './connection';
import { CliError, EXIT } from './errors';
import { detailsText, problemText } from './failures';
import type { FollowContext } from './follow';
import { MATERIAL_OPTIONS, materialsOf } from './materials';
import { counted, dateText, plain, shortened } from './output';
import { table } from './text-width';
import { answerHint, questionText, Transcript } from './transcript';

/** The most the contract answers at once. */
const PAGE_SIZE = 200;

const TITLE_COLUMNS = 60;

const isWorking = (status: unknown) => status === 'queued' || status === 'running';

const titleOf = ({ title, prompt }: SessionListItem) => shortened(title ?? prompt, TITLE_COLUMNS);

const STATES: Record<string, string> = {
  queued: 'queued',
  running: 'working',
  succeeded: 'done',
  failed: 'failed',
  cancelled: 'stopped',
};
const stateText = ({ status, awaitingAnswer }: SessionListItem) =>
  awaitingAnswer ? 'asks you' : (STATES[status] ?? plain(status));

async function allSessions(connection: RuntimeConnection): Promise<SessionListItem[]> {
  const sessions: SessionListItem[] = [];
  let cursor: string | undefined;
  do {
    const page = { limit: PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) };
    const list = await connection.request((client, options) => client.listSessions(page, options));
    sessions.push(...list.sessions);
    cursor = list.nextCursor;
  } while (cursor !== undefined);
  return sessions;
}

const readSession = (connection: RuntimeConnection, id: string): Promise<SessionSnapshot> =>
  connection.request((client, options) => client.getSessionSnapshot({ id }, options));

function sessionText(session: SessionSnapshot): string {
  const { skill, error, question } = session;
  return [
    titleOf(session),
    `ID:          ${session.id}`,
    `State:       ${stateText(session)}${session.cancelRequested ? ', stopping' : ''}`,
    ...(error
      ? [
          `Error:       ${problemText(error, 'the turn did not finish')}`,
          `             ${detailsText(error)}`,
        ]
      : []),
    ...(skill ? [`Skill:       ${plain(skill)}`] : []),
    `Created:     ${dateText(session.createdAt)}`,
    `Last active: ${dateText(session.activityAt)}`,
    ...(question ? ['', questionText(question)] : []),
  ].join('\n');
}

/**
 * Follows a conversation until the agent is done or asks something, across
 * disconnects and restarts of the runtime. Leaving never affects it.
 * Answers the exit code.
 */
async function follow(
  { connection, out, signal }: FollowContext,
  id: string,
  afterSeq: number,
): Promise<number> {
  const transcript = new Transcript(out, afterSeq);
  let seen = afterSeq;
  let live = false;
  /** Where the agent is done: what is left to print before leaving. */
  let over: SessionSnapshot | undefined;
  const frames = connection.frames<SessionStreamFrame>(
    (client, seq, options) => client.streamSessionEvents({ id, afterSeq: seq }, options),
    afterSeq,
  );

  try {
    for await (const frame of frames) {
      let settle = false;
      if ('from' in frame) {
        live = true;
        settle = true;
        // The newest events may be among those a backlog leaves out.
        seen = Math.max(seen, frame.seq);
      } else {
        const { type, data } = frame;
        seen = frame.seq;
        if (!out.json) transcript.add(frame);
        // `message_end` has all that the updates before it had.
        else if (type !== 'message_update') out.result(frame, '');
        if (type === 'session_updated') {
          if (data.deleted) {
            out.notice('The conversation was deleted.');
            return EXIT.unfinished;
          }
          // An older state in the backlog says nothing about now.
          if (isWorking(data.status)) over = undefined;
          else settle = live;
        }
      }
      if (settle) {
        const snapshot = await readSession(connection, id);
        over = isWorking(snapshot.status) ? undefined : snapshot;
        if (snapshot.queueWait) out.notice('Every worker is busy; the agent starts after them.');
      }
      if (over && seen >= over.seq) break;
    }
  } catch (error) {
    const resume = `  Go on from here: openmaic sessions follow ${id} --after ${seen}`;
    if (signal.aborted) {
      out.notice(
        `Stopped following; the agent goes on.\n${resume}\n  Stop the agent:  openmaic sessions stop ${id}`,
      );
      return EXIT.interrupted;
    }
    if (error instanceof CliError && error.exitCode === EXIT.connection) {
      throw new CliError(error.exitCode, `${error.message}\n${resume}`);
    }
    throw error;
  }
  if (!over) throw new Error('The frames of a conversation do not end on their own');

  out.endLine();
  if (out.json) out.result({ type: 'snapshot', snapshot: over }, '');
  const { status, question } = over;
  if (question) {
    transcript.ask(question);
    out.notice(answerHint(over)!);
    return EXIT.question;
  }
  if (status === 'succeeded') return EXIT.ok;
  out.notice(
    `${status === 'failed' ? 'The agent failed.' : 'The agent was stopped.'} ` +
      `Go on with: openmaic sessions send ${id} "..." --follow`,
  );
  return EXIT.unfinished;
}

const FOLLOW = { follow: { type: 'boolean' } } as const;

/** After a message was accepted: shows what comes of it, or says how to. */
function accepted(
  context: Context,
  { resource: { id }, seq }: CommandReceipt,
  values: Values,
): Promise<number> | number {
  // The receipt names the message: begin with it.
  if (values.follow) return follow(context, id, seq - 1);
  context.out.notice(`Follow it with: openmaic sessions follow ${id} --after ${seq - 1}`);
  return EXIT.ok;
}

function requiredText(text: string, what: string): string {
  if (!text.trim()) throw usage(`The ${what} is empty`);
  return text;
}

function optionalId(values: Values, name: string): string | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw usage(`--${name} takes an id`);
  return value;
}

/** The language of this terminal: the agent words its answers and errors in it. */
const locale = () => Intl.DateTimeFormat().resolvedOptions().locale;

async function courseRef(connection: RuntimeConnection, id: string) {
  const { name } = await connection.request(
    (client, options) => client.getCourseSnapshot({ id }, options),
    'course',
  );
  return { kind: 'course' as const, stageId: id, title: shortened(name, 100) || id };
}

const COMMANDS: Record<string, Command> = {
  'sessions new': {
    arguments: ['<message>'],
    options: {
      course: { type: 'string' },
      skill: { type: 'string' },
      ...MATERIAL_OPTIONS,
      ...FOLLOW,
    },
    async run(context, [message = ''], values) {
      const { connection, out } = context;
      const courseId = optionalId(values, 'course');
      const skill = optionalId(values, 'skill');
      const body = {
        text: requiredText(message, 'message'),
        locale: locale(),
        ...(courseId ? { courseId } : {}),
        ...(skill ? { skill } : {}),
        ...(await materialsOf(context, values, 'message')),
      };
      const receipt = await send(connection, { body }, (client, command, options) =>
        client.createSession(command, options),
      );
      const { id } = receipt.resource;
      out.result(receipt, id);
      if (values.follow) return follow(context, id, 0);
      out.notice(`Follow it with: openmaic sessions follow ${id}`);
      return EXIT.ok;
    },
  },

  'sessions list': {
    async run({ connection, out }) {
      const sessions = await allSessions(connection);
      if (out.json || sessions.length) {
        const rows = sessions.map((session) => [
          session.id,
          stateText(session),
          dateText(session.activityAt),
          titleOf(session),
        ]);
        out.result({ sessions }, table([['ID', 'STATE', 'LAST ACTIVE', 'TITLE'], ...rows]));
        if (!out.json) out.notice(counted(sessions.length, 'conversation'));
      } else {
        out.notice('There are no conversations. For whose they would be, see: openmaic --help');
      }
      return EXIT.ok;
    },
  },

  'sessions show': {
    arguments: ['<id>'],
    async run({ connection, out }, [id = '']) {
      const session = await readSession(connection, id);
      out.result(session, sessionText(session));
      out.notice(answerHint(session) ?? `Read it with: openmaic sessions follow ${session.id}`);
      return EXIT.ok;
    },
  },

  'sessions follow': {
    arguments: ['<id>'],
    options: { after: { type: 'string' } },
    async run(context, [id = ''], values) {
      const after = wholeNumber(values, 'after') ?? 0;
      if (after > 0) {
        const { seq } = await readSession(context.connection, id);
        if (after > seq) throw usage(`--after ${after} is past the last event, ${seq}`);
      }
      return follow(context, id, after);
    },
  },

  'sessions send': {
    arguments: ['<id>', '<message>'],
    options: { course: { type: 'string' }, ...MATERIAL_OPTIONS, ...FOLLOW },
    async run(context, [id = '', message = ''], values) {
      const { connection, out } = context;
      const text = requiredText(message, 'message');
      const courseId = optionalId(values, 'course');
      const courseRefs = courseId ? [await courseRef(connection, courseId)] : [];
      const body = {
        text,
        locale: locale(),
        ...(courseId ? { courseRefs } : {}),
        ...(await materialsOf(context, values, 'message')),
      };
      const receipt = await send(connection, { id, body }, (client, command, options) =>
        client.sendSessionMessage(command, options),
      );
      if (out.json || !values.follow) out.result(receipt, `Sent the message to ${id}`);
      return accepted(context, receipt, values);
    },
  },

  'sessions answer': {
    arguments: ['<id>'],
    options: {
      option: { type: 'string', multiple: true },
      text: { type: 'string' },
      question: { type: 'string' },
      ...FOLLOW,
    },
    async run(context, [id = ''], values) {
      const { connection, out } = context;
      const optionIds = (values.option ?? []) as string[];
      const text = values.text === undefined ? undefined : String(values.text);
      if (!optionIds.length && text === undefined) {
        throw usage('Say what you answer: --option <id>, or --text "..."');
      }
      if (text !== undefined) requiredText(text, 'answer');
      const questionSeq =
        wholeNumber(values, 'question') ?? (await readSession(connection, id)).question?.seq;
      if (!questionSeq) {
        throw new CliError(
          EXIT.refused,
          `The agent asks nothing now.\nSend it a message with: openmaic sessions send ${id} "..."`,
        );
      }
      const body = {
        questionSeq,
        source: text === undefined ? ('option' as const) : ('free_text' as const),
        ...(optionIds.length ? { optionIds } : {}),
        ...(text === undefined ? {} : { text }),
      };
      const receipt = await send(connection, { id, body }, (client, command, options) =>
        client.answerSessionQuestion(command, options),
      );
      if (out.json || !values.follow) out.result(receipt, `Answered the question of ${id}`);
      return accepted(context, receipt, values);
    },
  },

  'sessions stop': {
    arguments: ['<id>'],
    async run({ connection, out }, [id = '']) {
      const receipt = await send(connection, { id }, (client, command, options) =>
        client.cancelSession(command, options),
      );
      out.result(receipt, `Stopping the agent of ${id}`);
      return EXIT.ok;
    },
  },

  'sessions rename': {
    arguments: ['<id>', '<title>'],
    async run({ connection, out }, [id = '', text = '']) {
      const title = requiredText(text, 'title');
      const receipt = await send(connection, { id, body: { title } }, (client, command, options) =>
        client.renameSession(command, options),
      );
      out.result(receipt, `Renamed the conversation ${id} to: ${plain(title)}`);
      return EXIT.ok;
    },
  },

  'sessions delete': {
    arguments: ['<id>'],
    options: { yes: { type: 'boolean' } },
    async run({ connection, out }, [id = ''], values) {
      if (!values.yes) {
        const session = await readSession(connection, id);
        throw new CliError(
          EXIT.usage,
          'Nothing was deleted: a deleted conversation cannot be opened again, so this needs --yes.\n' +
            `  Conversation: ${titleOf(session)} (${stateText(session)})\n` +
            `  Delete it:    openmaic sessions delete ${session.id} --yes`,
        );
      }
      const receipt = await send(connection, { id }, (client, command, options) =>
        client.deleteSession(command, options),
      );
      out.result(receipt, `Deleted the conversation ${id}`);
      return EXIT.ok;
    },
  },
};

export const SESSION_COMMANDS: Record<string, Command> = Object.fromEntries(
  Object.entries(COMMANDS).map(([name, command]) => [name, { ...command, resource: 'session' }]),
);

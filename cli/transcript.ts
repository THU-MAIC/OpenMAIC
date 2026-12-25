/** A conversation as text: what a person reads of its events, and of its open question. */
import type {
  SessionEvent,
  SessionQuestion,
  SessionSnapshot,
} from '../runtime/contract/generated/sdk';

import { detailsText, problemText, remedyText } from './failures';
import { plain, prose, shortened, type Output } from './output';
import { table } from './text-width';

const COLUMNS = 100;

type Fields = Record<string, unknown>;
type Asked = Omit<SessionQuestion, 'seq'>;

const fields = (value: unknown) => (value && typeof value === 'object' ? value : {}) as Fields;
const list = (value: unknown) => (Array.isArray(value) ? value : []).map(fields);

const texts = (content: unknown) =>
  list(content)
    .map(({ type, text }) => (type === 'text' && typeof text === 'string' ? text : ''))
    .join('');

/** What the user sent, `> ` before each line. */
function sent(text: unknown, attached: string[] = []): string {
  const lines = prose(String(text ?? '')).trim();
  return [...(lines ? [lines] : []), ...attached].join('\n').replace(/^/gm, '> ');
}

const toolName = (data: Fields) => plain(data.toolName).replaceAll('_', ' ');

/** What a tool call is about, where its arguments say so in a few words. */
function subject(args: unknown): string {
  const { title, name, query, url } = fields(args);
  const found = [title, name, query, url].find((value) => value && typeof value === 'string');
  return found ? `: ${shortened(found as string, COLUMNS)}` : '';
}

/** The options that can be picked: `other` only names the written answer. */
const choices = ({ options = [] }: Asked) => options.filter(({ id }) => id !== 'other');

export function questionText(asked: Asked): string {
  const { question, details } = asked;
  const options = choices(asked).map(({ id, label, recommended }) => [
    plain(id),
    plain(label) + (recommended ? ' (recommended)' : ''),
  ]);
  return [
    ...(details ? [prose(details).trim(), ''] : []),
    prose(question).trim(),
    ...(options.length ? [table(options).replace(/^/gm, '  ')] : []),
  ].join('\n');
}

/** An id the model chose, as one word of a shell command. */
const shellWord = (id: string) =>
  /^[\w./:@%+][\w./:@%+-]*$/.test(id) ? id : `'${plain(id).replaceAll("'", `'\\''`)}'`;

/** How to answer the open question, or null. */
export function answerHint({ id, question }: SessionSnapshot): string | null {
  if (!question) return null;
  const options = choices(question);
  const example = options.find(({ recommended }) => recommended) ?? options[0];
  const command = `  openmaic sessions answer ${id} --question ${question.seq}`;
  return [
    'The agent waits for your answer. Answer with:',
    ...(example ? [`${command} --option=${shellWord(example.id)} --follow`] : []),
    `${command} --text="..." --follow`,
    ...(question.multiSelect ? ['Repeat --option to pick several.'] : []),
  ].join('\n');
}

type Block = 'user' | 'agent' | 'step' | 'question';

/** Prints a conversation as it goes on. */
export class Transcript {
  private last?: Block;
  /** As much as is printed of the message the agent is writing. */
  private written = '';
  private hasUserMessage: boolean;
  private questionSeq = 0;
  private readonly courses = new Set<unknown>();

  constructor(
    private readonly out: Output,
    afterSeq: number,
  ) {
    this.hasUserMessage = afterSeq > 0;
  }

  add({ seq, type, data }: SessionEvent): void {
    switch (type) {
      case 'session_start':
        // Started on the web with text alone: no other event has the first message.
        if (!this.hasUserMessage) this.print('user', sent(data.prompt));
        break;
      case 'user_message':
        this.hasUserMessage = true;
        this.print(
          'user',
          sent(data.text, [
            ...list(data.courseRefs).map(({ title }) => `(course: ${plain(title)})`),
            ...list(data.materials).map(
              ({ originalName, materialId }) => `(file: ${plain(originalName ?? materialId)})`,
            ),
          ]),
        );
        break;
      case 'message_update':
      case 'message_end': {
        const { role, content } = fields(data.message);
        if (role !== 'assistant') break;
        this.write(texts(content).trim());
        if (type === 'message_end') this.written = '';
        break;
      }
      case 'tool_execution_start':
        // The question of `ask_user` is an event of its own.
        if (data.toolName !== 'ask_user') this.step(toolName(data) + subject(data.args));
        break;
      case 'tool_execution_end':
        if (data.isError) {
          const reason = shortened(texts(fields(data.result).content), COLUMNS);
          this.step(`${toolName(data)} failed: ${reason}`);
        }
        break;
      case 'stage_link':
        if (this.courses.has(data.stageId)) break;
        this.courses.add(data.stageId);
        this.step(`course ${plain(data.stageId)}: ${shortened(String(data.title), COLUMNS)}`);
        break;
      case 'user_question':
        this.ask({ ...(data as Asked), seq });
        break;
      case 'session_end':
        this.written = '';
        if (data.status === 'failed') {
          const failure = { message: data.error, errorCode: data.errorCode };
          const lines = [
            `failed: ${problemText(failure, 'the turn did not finish')}`,
            remedyText(failure),
            detailsText(failure),
          ];
          this.step(lines.filter(Boolean).join('\n  '));
        }
        if (data.status === 'cancelled') this.step('stopped');
        break;
    }
  }

  /** Prints a question once, whether its event or the snapshot brings it. */
  ask(question: SessionQuestion): void {
    if (question.seq === this.questionSeq) return;
    this.questionSeq = question.seq;
    this.print('question', questionText(question));
  }

  /** Each event of a message has all of it so far: prints what is new. */
  private write(text: string): void {
    if (!text.startsWith(this.written)) {
      // The agent was interrupted, and writes its message again from the start.
      if (this.written.startsWith(text)) return;
      this.written = '';
    }
    if (text === this.written) return;
    if (!this.written || this.last !== 'agent') this.begin('agent');
    this.out.piece(prose(text.slice(this.written.length)));
    this.written = text;
  }

  private step(text: string): void {
    this.print('step', `* ${text}`);
  }

  private print(block: Block, text: string): void {
    this.begin(block);
    this.out.piece(`${text}\n`);
  }

  /** Sets a block apart by an empty line, except one step from the next. */
  private begin(block: Block): void {
    this.out.endLine();
    if (this.last && !(block === 'step' && this.last === 'step')) this.out.piece('\n');
    this.last = block;
  }
}

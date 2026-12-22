/**
 * The `openmaic` command line: a client of the Runtime contract. It knows the
 * generated SDK, the connection file and Node, and nothing of the server
 * (`tests/server/runtime/import-boundary.test.ts`).
 */
import { randomUUID } from 'node:crypto';
import { parseArgs, type ParseArgsConfig } from 'node:util';

import type { CommandReceipt, StartGenerationBody } from '../runtime/contract/generated/sdk';

import { RuntimeConnection, type ConnectionTimings } from './connection';
import { CliError, EXIT } from './errors';
import { follow } from './follow';
import { listText, nextStep, Output, outlineText, snapshotText, type Writer } from './output';
import { serve } from './serve';
import { localTarget, type Env } from './target';

const HELP = `Usage: openmaic <command> [options]

  serve                        Run the OpenMAIC runtime in the foreground
  generate <requirement>       Start generating a course and print the generation's id
      --follow                 Show its progress until it is over
      --outline-review <mode>  wait (default): wait for "runs confirm"
                               countdown: confirm it after a short pause
                               auto: confirm it at once
      --interactive            Plan an interactive course
      --task-engine            Plan with the task engine
      --agent <id>             Teach with this agent instead of generated ones (repeatable)
  runs list                    The generations that are not over
  runs show <id>               The state and outline of a generation
  runs follow <id>             Show its events so far, then its progress
      --after <n>              Only what comes after event n
  runs confirm <id>            Confirm the outline the generation waits on
      --revision <n>           Only if this is still its revision
  runs retry <id>              Run the failed step of a paused generation again
      --media <element-id>     Only this failed image or video
  runs cancel <id>             End a generation that has no course yet

Options for every command:
  --json                       Print JSON on stdout, one value per line
  -h, --help                   Show this help

Exit codes:
  0  done                       4  the runtime refused the request
  1  unexpected error           5  the followed generation paused or ended
  2  wrong usage                   without finishing its course
  3  no usable runtime          130  interrupted
`;

export interface Io {
  readonly stdout: Writer;
  readonly stderr: Writer;
  readonly env: Env;
  /** Aborted by Ctrl-C. */
  readonly signal: AbortSignal;
  /** Overrides for tests. */
  readonly timings?: ConnectionTimings;
}

interface Context {
  readonly out: Output;
  readonly env: Env;
  readonly signal: AbortSignal;
  readonly connection: RuntimeConnection;
}

type Values = Record<string, string | boolean | Array<string | boolean> | undefined>;

interface Command {
  readonly options?: NonNullable<ParseArgsConfig['options']>;
  /** The name of its one argument, if it takes one. */
  readonly argument?: string;
  run(context: Context, argument: string, values: Values): Promise<number>;
}

const usage = (message: string) => new CliError(EXIT.usage, `${message}\nSee: openmaic --help`);

function wholeNumber(values: Values, name: string): number | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) {
    throw usage(`--${name} takes a whole number`);
  }
  return Number(value);
}

const OUTLINE_REVIEWS = ['wait', 'countdown', 'auto'] as const;

function startBody(requirement: string, values: Values): StartGenerationBody {
  const outlineReview = OUTLINE_REVIEWS.find((mode) => mode === values['outline-review']);
  if (values['outline-review'] !== undefined && !outlineReview) {
    throw usage(`--outline-review is one of ${OUTLINE_REVIEWS.join(', ')}`);
  }
  if (!requirement.trim()) throw usage('The requirement is empty');
  return {
    requirement,
    ...(outlineReview ? { outlineReview } : {}),
    ...(values.interactive ? { interactive: true } : {}),
    ...(values['task-engine'] ? { taskEngine: true } : {}),
    ...(values.agent ? { agents: { mode: 'preset', agentIds: values.agent as string[] } } : {}),
  };
}

/** What a command on an existing generation prints. */
function accepted({ out }: Context, receipt: CommandReceipt, text: string): number {
  const { resource, seq } = receipt;
  out.result(receipt, text);
  out.notice(`Follow it with: openmaic runs follow ${resource.id} --after ${seq}`);
  return EXIT.ok;
}

const COMMANDS: Record<string, Command> = {
  serve: {
    run: ({ out, env, signal }) => serve(out, env, signal),
  },

  generate: {
    argument: '<requirement>',
    options: {
      follow: { type: 'boolean' },
      'outline-review': { type: 'string' },
      interactive: { type: 'boolean' },
      'task-engine': { type: 'boolean' },
      agent: { type: 'string', multiple: true },
    },
    async run(context, requirement, values) {
      const { connection, out } = context;
      const command = { idempotencyKey: randomUUID(), body: startBody(requirement, values) };
      const receipt = await connection.request((client, options) =>
        client.startGeneration(command, options),
      );
      const { id } = receipt.resource;
      out.result(receipt, id);
      if (values.follow) return follow(context, id, 0);
      out.notice(`Follow it with: openmaic runs follow ${id}`);
      return EXIT.ok;
    },
  },

  'runs list': {
    async run({ connection, out }) {
      const list = await connection.request((client, options) =>
        client.listGenerations({}, options),
      );
      if (out.json || list.generations.length) out.result(list, listText(list.generations));
      else out.notice('No generation is in progress, waiting or paused.');
      return EXIT.ok;
    },
  },

  'runs show': {
    argument: '<id>',
    async run({ connection, out }, id) {
      const snapshot = await connection.request((client, options) =>
        client.getGenerationSnapshot({ id }, options),
      );
      out.result(snapshot, snapshotText(snapshot));
      const next = nextStep(snapshot);
      if (next) out.notice(next);
      return EXIT.ok;
    },
  },

  'runs follow': {
    argument: '<id>',
    options: { after: { type: 'string' } },
    async run(context, id, values) {
      const after = wholeNumber(values, 'after') ?? 0;
      if (after > 0) {
        const { seq } = await context.connection.request((client, options) =>
          client.getGenerationSnapshot({ id }, options),
        );
        if (after > seq) throw usage(`--after ${after} is past the last event, ${seq}`);
      }
      return follow(context, id, after);
    },
  },

  'runs confirm': {
    argument: '<id>',
    options: { revision: { type: 'string' } },
    async run(context, id, values) {
      const { connection, out } = context;
      const snapshot = await connection.request((client, options) =>
        client.getGenerationSnapshot({ id }, options),
      );
      const outlineRevision = wholeNumber(values, 'revision') ?? snapshot.outline?.revision;
      if (!outlineRevision) {
        throw new CliError(EXIT.refused, `${id} has no outline to confirm yet.`);
      }
      const command = { id, idempotencyKey: randomUUID(), body: { outlineRevision } };
      const receipt = await connection.request((client, options) =>
        client.confirmGenerationOutline(command, options),
      );
      if (!out.json) out.notice(outlineText(snapshot));
      return accepted(context, receipt, `Confirmed the outline of ${id}`);
    },
  },

  'runs retry': {
    argument: '<id>',
    options: { media: { type: 'string' } },
    async run(context, id, values) {
      const media = typeof values.media === 'string' ? { media: { elementId: values.media } } : {};
      const command = { id, idempotencyKey: randomUUID(), body: media };
      const receipt = await context.connection.request((client, options) =>
        client.retryGeneration(command, options),
      );
      return accepted(context, receipt, `Trying ${id} again`);
    },
  },

  'runs cancel': {
    argument: '<id>',
    async run({ connection, out }, id) {
      const command = { id, idempotencyKey: randomUUID() };
      const receipt = await connection.request((client, options) =>
        client.cancelGeneration(command, options),
      );
      out.result(receipt, `Cancelled ${id}`);
      return EXIT.ok;
    },
  },
};

const GLOBAL_OPTIONS = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

/** The command named by the first words, wherever the options for every command stand. */
function findCommand(argv: readonly string[]) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: GLOBAL_OPTIONS,
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const has = (name: string) =>
    tokens.some((token) => token.kind === 'option' && token.name === name);
  if (has('help')) return { help: true } as const;
  const words = tokens.filter((token) => token.kind === 'positional');
  const named = words[0]?.value === 'runs' ? words.slice(0, 2) : words.slice(0, 1);
  const name = named.map(({ value }) => value).join(' ');
  if (name && !Object.hasOwn(COMMANDS, name)) throw usage(`Unknown command: ${name}`);
  const rest = argv.filter((_, index) => !named.some((word) => word.index === index));
  return { command: name ? COMMANDS[name] : undefined, rest, json: has('json') };
}

function parse(command: Command, rest: string[]): { argument: string; values: Values } {
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      options: { ...GLOBAL_OPTIONS, ...command.options },
      allowPositionals: true,
    });
  } catch (error) {
    throw usage((error as Error).message);
  }
  const { positionals, values } = parsed;
  if (positionals.length !== (command.argument ? 1 : 0)) {
    throw usage(
      command.argument
        ? `This command takes one argument, ${command.argument}${positionals.length > 1 ? '; put quotes around it' : ''}`
        : `Unexpected argument: ${positionals[0]}`,
    );
  }
  return { argument: positionals[0] ?? '', values };
}

/** Runs one command line and answers its exit code. */
export async function run(argv: readonly string[], io: Io): Promise<number> {
  const notice = (text: string) => void io.stderr.write(`${text}\n`);
  try {
    const found = findCommand(argv);
    if (found.help) {
      io.stdout.write(HELP);
      return EXIT.ok;
    }
    if (!found.command) {
      io.stderr.write(HELP);
      return EXIT.usage;
    }
    const { command, rest, json } = found;
    const { argument, values } = parse(command, rest);
    const out = new Output(io.stdout, io.stderr, json);
    const connection = new RuntimeConnection(localTarget(io.env), notice, io.signal, io.timings);
    const context = { out, env: io.env, signal: io.signal, connection };
    return await command.run(context, argument, values);
  } catch (error) {
    if (io.signal.aborted) {
      notice(
        'Interrupted. A command that was already sent may still take effect; see: openmaic runs list',
      );
      return EXIT.interrupted;
    }
    if (error instanceof CliError) {
      notice(`Error: ${error.message}`);
      return error.exitCode;
    }
    notice(`Unexpected error: ${(error as Error | null)?.stack ?? String(error)}`);
    return EXIT.unexpected;
  }
}

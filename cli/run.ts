/**
 * The `openmaic` command line: a client of the Runtime contract. It knows the
 * generated SDK, the connection file and Node, and nothing of the server
 * (`tests/server/runtime/import-boundary.test.ts`).
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

import type { CommandReceipt, StartGenerationBody } from '../runtime/contract/generated/sdk';

import { usage, wholeNumber, type Command, type Context, type Values } from './command';
import { RuntimeConnection, type ConnectionTimings } from './connection';
import { CliError, EXIT } from './errors';
import { EXPORT_COMMANDS } from './exports';
import { follow } from './follow';
import { LIBRARY_COMMANDS } from './library';
import { MATERIAL_COMMANDS, MATERIAL_OPTIONS, materialsOf } from './materials';
import { MODEL_COMMANDS } from './models';
import { listText, nextStep, Output, outlineText, snapshotText, type Writer } from './output';
import { PROFILE_COMMANDS } from './profile';
import { LIST_COMMAND, type Resource } from './refusals';
import { serve } from './serve';
import { SESSION_COMMANDS } from './sessions';
import { SKILL_COMMANDS } from './skills';
import { STUDY_COMMANDS, STUDY_HELP } from './studies';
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
      --file <path>            Upload this file and teach from it (repeatable)
      --material <id>          Teach from this material of the library (repeatable)
  runs list                    The generations that are not over
  runs show <id>               The state and outline of a generation
  runs follow <id>             Show its events so far, then its progress
      --after <n>              Only what comes after event n
  runs confirm <id>            Confirm the outline the generation waits on
      --revision <n>           Only if this is still its revision
  runs retry <id>              Run the failed step of a paused generation again
      --media <element-id>     Only this failed image or video
  runs cancel <id>             End a generation that has no course yet

  sessions new <message>       Start a conversation with the agent and print its id
      --course <id>            Work on this course instead of starting a new one
      --skill <id>             Let the agent use this skill
      --file, --material       Attach files, as for "generate"
      --follow                 Show it until the agent is done or asks a question
  sessions list                All conversations, the last active first
  sessions show <id>           Its state and the question the agent asks
  sessions follow <id>         Show it so far, then as it goes on, until the agent
                               is done or asks a question
      --after <n>              Only what comes after event n
  sessions send <id> <message> Send the agent another message
      --course <id>            Say that it is about this course
      --file, --material       Attach files, as for "generate"
      --follow                 As for "sessions new"
  sessions answer <id>         Answer the agent's question; at least one of:
      --option <id>            Pick this option (repeatable if several may be picked)
      --text <answer>          Answer in your own words
      --question <n>           Only if this is still the question
      --follow                 As for "sessions new"
  sessions stop <id>           Stop the agent. A message starts it again
  sessions rename <id> <title> Give a conversation another title
  sessions delete <id>         Stop the agent and delete the conversation
      --yes                    Do it. Without it, only show what would be deleted

${STUDY_HELP}

  materials upload <file>      Upload a file to the library and print its id
  materials list               All materials, the newest first
  materials show <id>          A material and whether it is processed
  materials download <id> <file>
                               Save the material as a new file
  materials rename <id> <name> Give a material another name
  materials retry <id>         Process it again after a failure or a stop
  materials stop <id>          Stop processing it
  materials delete <id>        Delete a material, or give up its upload
      --yes                    Do it. Without it, only show what would be deleted

  courses list                 All courses of the library, the last changed first
  courses show <id>            A course and its pages
  courses create <name>        Create an empty course and print its id
  courses rename <id> <name>   Give a course another name
  courses move <id>            File a course in a folder or in none; one of:
      --folder <id>            Into this folder
      --no-folder              Out of its folder
  courses delete <id>          Delete a course for good: it cannot be restored
      --yes                    Do it. Without it, only show what would be deleted

  export <course-id>           Make a file of a course and save it
      --format <format>        What to make:
                                 course-package  The whole course with its media
                                                 (.maic.zip), to import it again.
                                                 The default
                                 pptx            The slides as a PowerPoint file
                                 resource-pack   The slides and the interactive
                                                 pages, as a ZIP
                                 html            The course as one page that
                                                 opens without a network
                                 script-md       What the teacher says, as
                                                 Markdown
                                 script-docx     The same as a Word document
                                 video           An MP4 video
                                 video-project   A Hyperframes ZIP
                                 subtitles-srt   SubRip subtitles
                                 subtitles-vtt   WebVTT subtitles
    --resolution <size>        720p, 1080p (default), 4k
    --fps <rate>               24, 30 (default), 60
    --quality <preset>         draft, standard (default), high
    --burn-in-subtitles        Show subtitles in the video
      --slides-only            pptx, resource-pack: leave out the pages that stand
                               for quizzes, projects and interactive pages
      --narration              html: with the recorded narration and the videos
      --language <language>    Language of the words around the course, such as
                               en-US. Default: the language of this terminal
      -o, --output <file>      Save it as this new file. Default: the name of the
                               course, in the current directory

  folders list                 The folders of the library
  folders create <name>        Create a folder and print its id
  folders rename <id> <name>   Give a folder another name
  folders delete <id>          Delete a folder. Its courses are not deleted:
                               they stay in the library, in no folder

  models list                  The providers, what each slot uses and what is locked
  models set <slot> <provider:model>
                               Use this model for a slot. "off" turns the slot off
  models test <provider>       Try a provider with its stored key; it may cost a little
      --model <id>             With this model

  skills list                  The skills the agent can follow
  skills add <folder or zip>   Add a skill: a folder with a SKILL.md, or a zip of one.
                               Only the SKILL.md is kept. Prints its id
  skills remove <name>         Remove a skill you added

  profile show                 What the teachers and agents know about you
  profile set                  Change it; at least one of:
      --nickname <name>        What they call you ("" removes it)
      --bio <text>             What they should know about you ("" removes it)

Whose courses, folders, materials, conversations, studies, models, skills
and profile these are:
  Those of this installation. The web app shows the same ones when it runs for a
  single user (OWNER_SINGLE_USER=true, the default under Docker Compose) or for
  one team (PERSISTENCE_SHARED_OWNER_ID). Otherwise each browser has its own:
  they are not listed here, nor are the ones here listed there.

Options for every command:
  --json                       Print JSON on stdout, one value per line
  -h, --help                   Show this help
  --                           Only arguments follow: for an id or a name that
                               begins with "-"

Exit codes:
  0  done                       4  the runtime refused the request
  1  unexpected error           5  what was followed failed or was stopped
  2  wrong usage                6  the followed conversation waits for an answer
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

const GENERATION_COMMANDS: Record<string, Command> = {
  serve: {
    options: { 'init-local': { type: 'boolean' } },
    run: ({ out, env, signal }, _, values) => serve(out, env, signal, !!values['init-local']),
  },

  generate: {
    arguments: ['<requirement>'],
    options: {
      follow: { type: 'boolean' },
      'outline-review': { type: 'string' },
      interactive: { type: 'boolean' },
      'task-engine': { type: 'boolean' },
      agent: { type: 'string', multiple: true },
      ...MATERIAL_OPTIONS,
    },
    async run(context, [requirement = ''], values) {
      const { connection, out } = context;
      const start = startBody(requirement, values);
      const body = { ...start, ...(await materialsOf(context, values, 'course')) };
      const command = { idempotencyKey: randomUUID(), body };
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
    arguments: ['<id>'],
    async run({ connection, out }, [id = '']) {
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
    arguments: ['<id>'],
    options: { after: { type: 'string' } },
    async run(context, [id = ''], values) {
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
    arguments: ['<id>'],
    options: { revision: { type: 'string' } },
    async run(context, [id = ''], values) {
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
    arguments: ['<id>'],
    options: { media: { type: 'string' } },
    async run(context, [id = ''], values) {
      const media = typeof values.media === 'string' ? { media: { elementId: values.media } } : {};
      const command = { id, idempotencyKey: randomUUID(), body: media };
      const receipt = await context.connection.request((client, options) =>
        client.retryGeneration(command, options),
      );
      return accepted(context, receipt, `Trying ${id} again`);
    },
  },

  'runs cancel': {
    arguments: ['<id>'],
    async run({ connection, out }, [id = '']) {
      const command = { id, idempotencyKey: randomUUID() };
      const receipt = await connection.request((client, options) =>
        client.cancelGeneration(command, options),
      );
      out.result(receipt, `Cancelled ${id}`);
      return EXIT.ok;
    },
  },
};

const COMMANDS: Record<string, Command> = {
  ...GENERATION_COMMANDS,
  ...SESSION_COMMANDS,
  ...STUDY_COMMANDS,
  ...MATERIAL_COMMANDS,
  ...LIBRARY_COMMANDS,
  ...MODEL_COMMANDS,
  ...SKILL_COMMANDS,
  ...PROFILE_COMMANDS,
  ...EXPORT_COMMANDS,
};

/** The first words of the commands named by two. */
const GROUPS = [
  'runs',
  'sessions',
  'studies',
  'materials',
  'courses',
  'folders',
  'models',
  'skills',
  'profile',
];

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
  const named = GROUPS.includes(words[0]?.value ?? '') ? words.slice(0, 2) : words.slice(0, 1);
  const name = named.map(({ value }) => value).join(' ');
  if (name && !Object.hasOwn(COMMANDS, name)) throw usage(`Unknown command: ${name}`);
  const rest = argv.filter((_, index) => !named.some((word) => word.index === index));
  return { command: name ? COMMANDS[name] : undefined, rest, json: has('json') };
}

function parse(command: Command, rest: string[]): { args: string[]; values: Values } {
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
  const { positionals: args, values } = parsed;
  const names = command.arguments ?? [];
  if (args.length !== names.length) throw usage(argumentProblem(names, args));
  return { args, values };
}

function argumentProblem(names: readonly string[], args: readonly string[]): string {
  if (!names.length) return `Unexpected argument: ${args[0]}`;
  const count = names.length === 1 ? 'one argument' : `${names.length} arguments`;
  const quotes = args.length > names.length ? `; put quotes around ${names.at(-1)}` : '';
  return `This command takes ${count}, ${names.join(' ')}${quotes}`;
}

/** Runs one command line and answers its exit code. */
export async function run(argv: readonly string[], io: Io): Promise<number> {
  const notice = (text: string) => void io.stderr.write(`${text}\n`);
  let resource: Resource = 'generation';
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
    resource = command.resource ?? resource;
    const { args, values } = parse(command, rest);
    const out = new Output(io.stdout, io.stderr, json);
    const connection = new RuntimeConnection(
      localTarget(io.env),
      (text) => out.notice(text),
      io.signal,
      io.timings,
      resource,
    );
    const context = { out, env: io.env, signal: io.signal, connection };
    return await command.run(context, args, values);
  } catch (error) {
    if (io.signal.aborted) {
      notice(
        `Interrupted. A command that was already sent may still take effect; see: ${LIST_COMMAND[resource]}`,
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

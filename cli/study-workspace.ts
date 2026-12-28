/** Workspace operations target the environment and epoch the learner actually saw. */
import { readFrames, type PblTerminalFrame } from '../runtime/contract/generated/sdk';

import { wholeNumber, type Command, type Values } from './command';
import { isUnreachable } from './connection';
import { EXIT } from './errors';
import { prose } from './output';
import {
  byId,
  confirmed,
  flag,
  hash,
  id,
  number,
  read,
  required,
  text,
  write,
} from './study-command';

export const WORKSPACE_HELP = `
  studies workspace <id>       Inspect the workspace, epoch, commands and terminals
  Workspace writes take --revision <n> and --environment <id> from that view:
  studies create <id> <path>   Create a file [--text <contents>]
  studies rename <id> <path> <destination> --hash <hash>
  studies delete <id> <path> --hash <hash> --yes
  studies run <id> <command>   Run in the project sandbox (--epoch <n>)
  studies stop <id>            Stop workspace processes (--epoch <n>)
  studies terminal <id>        Open a terminal (--epoch <n>)
  studies output <id> <terminal> --environment <id>   Live output only
  studies input <id> <terminal> <text>               Send exact input
  studies resize <id> <terminal> --cols <n> --rows <n>
  Application commands also take --epoch <n> and optional --source <sequence>:
  studies app-open <id>        Start the application and print its status
  studies app-restart <id>     Restart it
  studies app-status <id>      Check it
  studies app-stop <id> <run>  Stop this run
  studies app-frontend <id>    Request a frontend preview
  studies app-renew <id> <run> --source <sequence>   Renew the preview`;

const env = { revision: text, environment: text };
const observed = { ...env, epoch: text };
const app = { ...observed, source: text };

function environment(v: Values) {
  return { revision: number(v, 'revision'), environmentId: required(v, 'environment') };
}
function epoch(v: Values) {
  return { ...environment(v), epoch: number(v, 'epoch') };
}
function file(path: string, v: Values) {
  return { ...environment(v), epoch: wholeNumber(v, 'epoch'), path };
}
function application([id]: string[], v: Values) {
  return { id, body: { ...epoch(v), sourceSequence: v.source as string | undefined } };
}

// The terminal has no replay cursor. A new attachment after a disconnect
// must not look like an uninterrupted transcript.
const output: Command = {
  resource: 'study',
  arguments: [...id, '<terminal>'],
  options: { environment: text },
  async run({ connection, out }, [id, terminalId], values) {
    const environmentId = required(values, 'environment');
    const response = await connection.request((client, options) =>
      client.streamPblTerminal({ id, terminalId, environmentId }, options),
    );
    const decoder = new TextDecoder();
    try {
      for await (const frame of readFrames<PblTerminalFrame>(response)) {
        if (out.json) out.result(frame, '');
        else if (frame.type === 'output') {
          const bytes = Buffer.from(frame.base64, 'base64');
          out.piece(prose(decoder.decode(bytes, { stream: true })));
        }
        if (frame.type === 'exit') return EXIT.ok;
        if (frame.type === 'disconnected') break;
      }
    } catch (error) {
      if (!isUnreachable(error)) throw error;
    } finally {
      out.piece(prose(decoder.decode()));
      out.endLine();
    }
    out.notice('Terminal disconnected. Earlier output cannot be replayed.');
    return EXIT.unfinished;
  },
};

export const WORKSPACE_COMMANDS: Record<string, Command> = {
  'studies workspace': read(
    id,
    {},
    byId,
    (c) => c.getPblWorkspace,
    (w) =>
      [
        `Environment: ${w.environmentId}   revision ${w.revision}   epoch ${w.epoch}`,
        `Edit: ${w.canEdit}   Manage files: ${w.canManageFiles}   Run: ${w.canRun}`,
        w.editReason,
        ...w.commands.map(
          (command) => `${command.id}  ${command.state}\n${command.stdout}\n${command.stderr}`,
        ),
        ...w.terminals.map((t) => `Terminal: ${t.id}  ${t.state}`),
        w.applicationRuntime && `Application: ${JSON.stringify(w.applicationRuntime)}`,
      ]
        .filter(Boolean)
        .join('\n'),
  ),
  'studies create': write(
    [...id, '<path>'],
    { ...observed, text },
    ([id, path], v) => ({
      id,
      body: { ...file(path, v), text: v.text as string | undefined },
    }),
    (c) => c.pblWorkspaceCreate,
  ),
  'studies rename': write(
    [...id, '<path>', '<destination>'],
    { ...observed, hash: text },
    ([id, path, destination], v) => ({
      id,
      body: { ...file(path, v), destination, expectedHash: hash(v) },
    }),
    (c) => c.pblWorkspaceRename,
  ),
  'studies delete': write(
    [...id, '<path>'],
    { ...observed, hash: text, yes: flag },
    ([id, path], v) => {
      confirmed(v);
      return { id, body: { ...file(path, v), expectedHash: hash(v) } };
    },
    (c) => c.pblWorkspaceDelete,
  ),
  'studies run': write(
    [...id, '<command>'],
    observed,
    ([id, text], v) => ({ id, body: { ...epoch(v), text } }),
    (c) => c.pblWorkspaceRun,
  ),
  'studies stop': write(
    id,
    observed,
    ([id], v) => ({ id, body: epoch(v) }),
    (c) => c.pblWorkspaceStop,
  ),
  'studies terminal': write(
    id,
    observed,
    ([id], v) => ({ id, body: epoch(v) }),
    (c) => c.pblWorkspaceTerminal,
  ),
  'studies output': output,
  'studies input': write(
    [...id, '<terminal>', '<text>'],
    env,
    ([id, terminalId, data], v) => ({
      id,
      body: { ...environment(v), terminalId, data },
    }),
    (c) => c.pblWorkspaceInput,
  ),
  'studies resize': write(
    [...id, '<terminal>'],
    { ...env, cols: text, rows: text },
    ([id, terminalId], v) => ({
      id,
      body: { ...environment(v), terminalId, cols: number(v, 'cols'), rows: number(v, 'rows') },
    }),
    (c) => c.pblWorkspaceInput,
  ),
  'studies app-open': write(id, app, application, (c) => c.pblApplicationOpen),
  'studies app-restart': write(id, app, application, (c) => c.pblApplicationRestart),
  'studies app-status': write(id, app, application, (c) => c.pblApplicationStatus),
  'studies app-frontend': write(id, app, application, (c) => c.pblApplicationFrontend),
  'studies app-stop': write(
    [...id, '<run>'],
    app,
    ([id, runId], v) => ({
      id,
      body: { ...epoch(v), sourceSequence: v.source as string | undefined, runId },
    }),
    (c) => c.pblApplicationStop,
  ),
  'studies app-renew': write(
    [...id, '<run>'],
    app,
    ([id, runId], v) => ({
      id,
      body: { ...epoch(v), sourceSequence: required(v, 'source'), runId },
    }),
    (c) => c.pblApplicationRenew,
  ),
};

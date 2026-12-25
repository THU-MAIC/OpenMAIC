import { Type, type TSchema } from 'typebox';

import type { OperationDefinition } from './routes';
import { CommandReceipt, Seq } from './schema/common';
import {
  ContentHash,
  PblCommandResult,
  PblTerminal,
  PblWorkspace,
  StudyId,
} from './schema/pbl-studies';

const PblApplicationObservation = Type.Object({
  observedAt: Type.String(),
  state: Type.Union([
    Type.Literal('stopped'),
    Type.Literal('starting'),
    Type.Literal('running'),
    Type.Literal('failed'),
    Type.Literal('unknown'),
  ]),
  commandState: Type.Optional(Type.String()),
  exitCode: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  httpStatus: Type.Optional(Type.Integer()),
  sourceChanged: Type.Optional(Type.Boolean()),
  runId: Type.Optional(StudyId),
  cancelledRunId: Type.Optional(StudyId),
  output: Type.Optional(Type.String()),
  preview: Type.Optional(Type.Object({ url: Type.String(), expiresAt: Type.Number() })),
});
const strict = { additionalProperties: false } as const;
const PblTerminalFrame = Type.Union([
  Type.Object(
    {
      type: Type.Union([Type.Literal('ready'), Type.Literal('exit'), Type.Literal('disconnected')]),
    },
    strict,
  ),
  Type.Object({ type: Type.Literal('output'), base64: Type.String() }, strict),
]);

export const pblWorkspaceSchemas = { PblApplicationObservation, PblTerminalFrame };

const study = '/v1/pbl-studies/{id}';
const tag = 'pbl-studies';
const params = Type.Object({ id: StudyId });
const command = <B extends TSchema, R extends TSchema>(
  path: string,
  summary: string,
  body: B,
  result: R,
) =>
  ({
    method: 'POST',
    path: study + '/' + path,
    tag,
    summary,
    params,
    body,
    command: true,
    maxBodyBytes: path.startsWith('application/') ? 4096 : 256_000,
    description:
      path === 'application/open' || path === 'application/restart'
        ? 'Use a fresh UUID as the Idempotency-Key. Repeat that key to observe the same run and obtain a fresh preview when ready, without restarting it.'
        : 'Use a fresh UUID as the Idempotency-Key. A duplicate returns the receipt without replaying the action or returning live output or credentials.',
    errors: [400, 403, 404, 409, 413, 429, 503],
    response: {
      kind: 'json',
      status: 202,
      schema: Type.Object({ ...CommandReceipt.properties, result: Type.Optional(result) }),
      description: 'The receipt and any live result',
    },
  }) as const;

const environment = { revision: Seq, environmentId: StudyId };
const file = { ...environment, epoch: Type.Optional(Seq), path: Type.String({ minLength: 1 }) };
const changed = Type.Object({ changed: Type.Literal(true) });
const observed = { ...environment, epoch: Seq };
const terminal = { ...environment, terminalId: StudyId };
const sourceSequence = Type.String({ pattern: '^[0-9]{1,20}$' });
const application = { ...observed, sourceSequence: Type.Optional(sourceSequence) };

export const pblWorkspaceOperations = {
  getPblWorkspace: {
    method: 'GET',
    tag,
    params,
    path: study + '/workspace',
    summary: 'Inspect the current workspace without extending its lifetime',
    response: {
      kind: 'json',
      status: 200,
      schema: PblWorkspace,
      description: 'Workspace and live processes',
    },
    errors: [400, 403, 404, 409, 503],
  },
  streamPblTerminal: {
    method: 'GET',
    tag,
    params,
    path: study + '/workspace/terminal',
    query: Type.Object({ environmentId: StudyId, terminalId: StudyId }),
    summary: 'Follow live terminal output',
    description: 'Terminal output has no replay log or resume cursor.',
    response: {
      kind: 'sse',
      frame: PblTerminalFrame,
      description: 'Live terminal output and lifecycle events',
    },
    errors: [400, 403, 404, 409, 429, 503],
  },
  pblWorkspaceCreate: command(
    'workspace/create',
    'Create a project file',
    Type.Object({ ...file, text: Type.Optional(Type.String()) }, strict),
    changed,
  ),
  pblWorkspaceDelete: command(
    'workspace/delete',
    'Delete a project file at its observed hash',
    Type.Object({ ...file, expectedHash: ContentHash }, strict),
    changed,
  ),
  pblWorkspaceRename: command(
    'workspace/rename',
    'Rename a project file at its observed hash',
    Type.Object(
      { ...file, destination: Type.String({ minLength: 1 }), expectedHash: ContentHash },
      strict,
    ),
    changed,
  ),
  pblWorkspaceRun: command(
    'workspace/run',
    'Run a workspace command',
    Type.Object({ ...observed, text: Type.String({ minLength: 1, maxLength: 16_000 }) }, strict),
    PblCommandResult,
  ),
  pblWorkspaceTerminal: command(
    'workspace/terminal',
    'Start a terminal',
    Type.Object(observed, strict),
    PblTerminal,
  ),
  pblWorkspaceInput: command(
    'workspace/input',
    'Send terminal input or resize the terminal',
    Type.Union([
      Type.Object({ ...terminal, data: Type.String({ maxLength: 16_384 }) }, strict),
      Type.Object(
        {
          ...terminal,
          cols: Type.Integer({ minimum: 1, maximum: 400 }),
          rows: Type.Integer({ minimum: 1, maximum: 200 }),
        },
        strict,
      ),
    ]),
    Type.Object({ accepted: Type.Literal(true) }),
  ),
  pblWorkspaceStop: command(
    'workspace/stop',
    'Stop processes in the observed workspace generation',
    Type.Object(observed, strict),
    Type.Object({ stopped: Type.Literal(true) }),
  ),
  pblApplicationOpen: command(
    'application/open',
    'Open the project application',
    Type.Object(application, strict),
    PblApplicationObservation,
  ),
  pblApplicationRestart: command(
    'application/restart',
    'Restart the project application',
    Type.Object(application, strict),
    PblApplicationObservation,
  ),
  pblApplicationStatus: command(
    'application/status',
    'Probe the current project application',
    Type.Object(application, strict),
    PblApplicationObservation,
  ),
  pblApplicationStop: command(
    'application/stop',
    'Stop the observed application run',
    Type.Object({ ...application, runId: StudyId }, strict),
    PblApplicationObservation,
  ),
  pblApplicationFrontend: command(
    'application/frontend',
    'Open the standalone frontend',
    Type.Object(application, strict),
    PblApplicationObservation,
  ),
  pblApplicationRenew: command(
    'application/renew',
    'Renew the current preview grant',
    Type.Object({ ...observed, sourceSequence, runId: StudyId }, strict),
    PblApplicationObservation,
  ),
} as const satisfies Record<string, OperationDefinition>;

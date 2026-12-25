/** What a command of `openmaic` is made of. */
import { randomUUID } from 'node:crypto';
import type { ParseArgsConfig } from 'node:util';

import type { RequestOptions, RuntimeClient } from '../runtime/contract/generated/sdk';

import type { RuntimeConnection } from './connection';
import { CliError, EXIT } from './errors';
import type { Output } from './output';
import type { Resource } from './refusals';
import type { Env } from './target';

export interface Context {
  readonly out: Output;
  readonly env: Env;
  readonly signal: AbortSignal;
  readonly connection: RuntimeConnection;
}

export type Values = Record<string, string | boolean | Array<string | boolean> | undefined>;

export interface Command {
  /** What it works on. Default: generations. */
  readonly resource?: Resource;
  readonly options?: NonNullable<ParseArgsConfig['options']>;
  /** The names of its arguments, all of them required. */
  readonly arguments?: readonly string[];
  /** `args` has one entry for each name in `arguments`. */
  run(context: Context, args: string[], values: Values): Promise<number>;
}

export const usage = (message: string) =>
  new CliError(EXIT.usage, `${message}\nSee: openmaic --help`);

export function wholeNumber(values: Values, name: string): number | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) {
    throw usage(`--${name} takes a whole number`);
  }
  return Number(value);
}

/** Sends one command. However often it has to be sent, its key stays the same. */
export function send<Fields extends object, Answer>(
  connection: RuntimeConnection,
  fields: Fields,
  operation: (
    client: RuntimeClient,
    command: Fields & { idempotencyKey: string },
    options: RequestOptions,
  ) => Promise<Answer>,
  /** What it is about, if that is not what the command works on. */
  resource?: Resource,
): Promise<Answer> {
  const command = { ...fields, idempotencyKey: randomUUID() };
  return connection.request((client, options) => operation(client, command, options), resource);
}

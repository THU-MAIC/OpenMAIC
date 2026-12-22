/** What a command of `openmaic` is made of. */
import type { ParseArgsConfig } from 'node:util';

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

/** Common input and receipt handling for study and workspace commands. */
import { randomUUID } from 'node:crypto';
import type {
  CommandReceipt,
  RequestOptions,
  RuntimeClient,
} from '../runtime/contract/generated/sdk';

import { usage, wholeNumber, type Command, type Values } from './command';
import { EXIT } from './errors';
import { plain, prose } from './output';

export const text = { type: 'string' } as const;
export const flag = { type: 'boolean' } as const;
export const id = ['<id>'];
export const byId = ([id]: string[]) => ({ id });

export function required(values: Values, name: string) {
  const value = values[name];
  if (typeof value !== 'string' || !value) throw usage(`--${name} is required`);
  return value;
}

export function number(values: Values, name: string) {
  const n = wholeNumber(values, name);
  if (n === undefined) throw usage(`--${name} is required`);
  return n;
}

export function hash(values: Values) {
  const value = required(values, 'hash');
  if (!/^[a-f0-9]{64}$/.test(value)) throw usage('Use the hash shown by studies file or show');
  return value;
}

export function confirmed(values: Values) {
  if (!values.yes) throw usage('This discards saved work. Repeat with --yes to confirm.');
}

type Operation<Input, Answer> = (
  client: RuntimeClient,
) => (input: Input, options: RequestOptions) => Promise<Answer>;

export function read<Input, Answer>(
  args: string[],
  options: Command['options'],
  fields: (args: string[], values: Values) => Input,
  operation: Operation<NoInfer<Input>, Answer>,
  render: (answer: Answer) => string,
): Command {
  return {
    resource: 'study',
    arguments: args,
    options,
    async run({ connection, out }, args, values) {
      const input = fields(args, values);
      const result = await connection.request((client, options) =>
        operation(client)(input, options),
      );
      out.result(result, out.json ? '' : prose(render(result)));
      return EXIT.ok;
    },
  };
}

type Receipt = CommandReceipt & { result?: unknown };

export function write<Fields extends object>(
  args: string[],
  options: Command['options'],
  fields: (args: string[], values: Values, key: string) => Fields,
  operation: Operation<NoInfer<Fields> & { idempotencyKey: string }, Receipt>,
): Command {
  return {
    resource: 'study',
    arguments: args,
    options: { ...options, key: text },
    async run({ connection, out }, args, values) {
      // Capture the original revision, observed turn and file contents once.
      // Never refresh a precondition or mint another key after a disconnect.
      const key = values.key === undefined ? randomUUID() : required(values, 'key');
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(key))
        throw usage('--key takes a lower-case UUID');
      const input = { ...fields(args, values, key), idempotencyKey: key };
      out.notice(`Request key: ${key}`);
      const receipt = await connection.request((client, options) =>
        operation(client)(input, options),
      );
      const { resource, seq, duplicate, result } = receipt;
      out.result(
        receipt,
        plain(resource.id) +
          (result === undefined ? '' : '\n' + prose(JSON.stringify(result, null, 2))),
      );
      out.notice(`${duplicate ? 'Already accepted' : 'Accepted'} at revision ${seq}.`);
      return EXIT.ok;
    },
  };
}

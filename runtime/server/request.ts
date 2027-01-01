/**
 * The parts of an HTTP request a handler reads, checked against the
 * operation's contract schemas. A refusal says where the request is wrong,
 * never what it held.
 */
import type { IncomingMessage } from 'node:http';

import { Value } from 'typebox/value';

import {
  IDEMPOTENCY_KEY_HEADER,
  IdempotencyKey,
  type OperationDefinition,
} from '@/runtime/contract';
import { capBodyStream } from '@/lib/server/capped-stream';

import { uploadDeadline } from './node-web';
import { refuse, type ErrorResult } from './handler';

type Parsed<T> = { readonly value: T } | { readonly refusal: ErrorResult };
type Headers = Readonly<Record<string, string | undefined>>;

const invalid = (message: string) => ({ refusal: refuse(400, 'INVALID_REQUEST', message) });

/**
 * The body's bytes, or null as soon as more than `maxBytes` arrived: what is
 * left is not read. Rejects when the caller goes away first.
 */
export function readCapped(
  req: IncomingMessage,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer<ArrayBuffer> | null> {
  if (Number(req.headers['content-length'] ?? 0) > maxBytes) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    if (req.destroyed) throw new Error('The caller closed the request');
    const abort = () => req.destroy();
    signal?.addEventListener('abort', abort, { once: true });
    const deadline = uploadDeadline(req);
    const chunks: Buffer[] = [];
    let size = 0;
    const settle = (finish: () => void) => {
      signal?.removeEventListener('abort', abort);
      clearTimeout(deadline);
      req.off('data', onData).off('end', onEnd).off('error', onGone).off('close', onGone);
      finish();
    };
    const onData = (chunk: Buffer) => {
      deadline.refresh();
      size += chunk.byteLength;
      if (size > maxBytes) {
        req.pause();
        settle(() => resolve(null));
      } else {
        chunks.push(chunk);
      }
    };
    const onEnd = () => settle(() => resolve(Buffer.concat(chunks)));
    const onGone = () => settle(() => reject(new Error('The caller closed the request')));
    req.on('data', onData).on('end', onEnd).on('error', onGone).on('close', onGone);
  });
}

/** {@link readCapped} for a standard request. */
export async function readCappedStream(
  req: Request,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer<ArrayBuffer> | null> {
  if (Number(req.headers.get('content-length')) > maxBytes) return null;
  if (!req.body) return Buffer.alloc(0);
  // Aborting the pipe errors the parser and cancels the upstream socket read.
  const input = signal
    ? req.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal })
    : req.body;
  const capped = capBodyStream(input, maxBytes);
  try {
    return Buffer.from(await new Response(capped.stream).arrayBuffer());
  } catch (error) {
    if (capped.exceeded()) return null;
    throw error;
  }
}

/** Reads a request's body; null when it is larger than `maxBytes`. */
export type ReadBytes = (
  maxBytes: number,
  deadline?: AbortSignal,
) => Promise<Buffer<ArrayBuffer> | null>;

/** The body of an operation that has one: JSON, or the bytes of a `PUT` without a schema. */
export async function readBody(
  readBytes: ReadBytes,
  operation: OperationDefinition,
  deadline?: AbortSignal,
): Promise<Parsed<unknown>> {
  const raw = operation.method === 'PUT' && !operation.body;
  if (!operation.body && !raw) return { value: undefined };
  const maxBytes = operation.maxBodyBytes ?? 64 * 1024;
  const bytes = await readBytes(maxBytes, deadline);
  if (!bytes) {
    // The rest of the body is still on its way: this connection cannot serve
    // another request.
    return {
      refusal: refuse(413, 'INVALID_REQUEST', `The body may be at most ${maxBytes} bytes`, {
        connection: 'close',
      }),
    };
  }
  if (raw) return { value: bytes };
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return invalid('The body is not valid JSON');
  }
  if (!Value.Check(operation.body!, value)) {
    // Only names of the schema appear in a path; the values do not.
    const at = Value.Errors(operation.body!, value)[0]?.instancePath;
    return invalid(`The body does not match the contract${at ? ` at ${at}` : ''}`);
  }
  return { value };
}

/** The `Idempotency-Key` of a command. */
export function readIdempotencyKey(
  headers: Headers,
  operation: OperationDefinition,
): Parsed<string | undefined> {
  if (!operation.command) return { value: undefined };
  const key = headers[IDEMPOTENCY_KEY_HEADER];
  if (key === undefined) return invalid('A command needs an Idempotency-Key header');
  if (!Value.Check(IdempotencyKey, key)) {
    return invalid('Idempotency-Key must be 1 to 128 characters of letters, digits and ._:-');
  }
  return { value: key };
}

/**
 * The query parameters of an operation. One the operation does not have is
 * ignored; a repeated one is refused, since either value would be a guess.
 */
export function readQuery(
  query: URLSearchParams,
  operation: OperationDefinition,
): Parsed<Record<string, string | number | boolean> | undefined> {
  if (!operation.query) return { value: undefined };
  const value: Record<string, string | number | boolean> = {};
  for (const [name, schema] of Object.entries(operation.query.properties)) {
    const [text, ...more] = query.getAll(name);
    if (more.length > 0) return invalid(`The query parameter ${name} is repeated`);
    if (text !== undefined) {
      const { type } = schema as { type?: unknown };
      // At most 15 digits: always a safe integer. Anything else fails the schema.
      if (type === 'integer' && /^(?:\d{1,15}|-[1-9]\d{0,14})$/.test(text))
        value[name] = Number(text);
      else if (type === 'boolean' && /^(true|false)$/.test(text)) value[name] = text === 'true';
      else value[name] = text;
    }
    const required = operation.query.required?.includes(name);
    if (text === undefined ? required : !Value.Check(schema, value[name])) {
      return invalid(
        `The query parameter ${name} is ${text === undefined ? 'missing' : 'invalid'}`,
      );
    }
  }
  return { value };
}

/** The cursor of a stream: `Last-Event-ID` (a reconnecting EventSource), else `afterSeq`. */
export function readCursor(
  headers: Headers,
  query: URLSearchParams,
  operation: OperationDefinition,
): Parsed<number> {
  if (operation.response.kind !== 'sse') return { value: 0 };
  const cursor = headers['last-event-id'] || query.get('afterSeq');
  if (cursor === null) return { value: 0 };
  // At most 15 digits: always a safe integer.
  if (!/^\d{1,15}$/.test(cursor)) {
    return invalid('afterSeq (or Last-Event-ID) must be a sequence number');
  }
  return { value: Number(cursor) };
}

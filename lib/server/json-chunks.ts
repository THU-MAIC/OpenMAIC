/**
 * `JSON.stringify(value)` as UTF-8 pieces, for a value with many large strings
 * (a document with its images inline). The event loop runs between the pieces,
 * and the text is never in memory as a whole.
 */
import { setImmediate } from 'node:timers/promises';

const CHUNK_CHARS = 1024 * 1024;

function* parts(value: unknown): Generator<string> {
  const plain =
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { toJSON?: unknown }).toJSON !== 'function';
  if (!plain) {
    yield JSON.stringify(value) ?? 'null';
    return;
  }
  const list = Array.isArray(value);
  yield list ? '[' : '{';
  let separator = '';
  for (const [key, entry] of list ? value.entries() : Object.entries(value)) {
    if (!list && (entry === undefined || typeof entry === 'function')) continue;
    yield list ? separator : `${separator}${JSON.stringify(key)}:`;
    yield* parts(entry);
    separator = ',';
  }
  yield list ? ']' : '}';
}

export async function* jsonChunks(value: unknown): AsyncGenerator<Buffer> {
  let text = '';
  for (const part of parts(value)) {
    text += part;
    if (text.length < CHUNK_CHARS) continue;
    yield Buffer.from(text, 'utf8');
    text = '';
    await setImmediate();
  }
  yield Buffer.from(text, 'utf8');
}

/**
 * A speech operation of the Runtime contract, answered by its handler without a
 * listener. The request and the answer are checked against the contract. The
 * handler is imported per call, so a test can reset its modules.
 */
import { Value } from 'typebox/value';

import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { operations } from '@/runtime/contract';

type SpeechOperation =
  | 'synthesizeSpeech'
  | 'transcribe'
  | 'listVoices'
  | 'registerVoice'
  | 'deleteVoice';

interface SpeechRequest {
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
  /** The voice of `deleteVoice`. */
  id?: string;
  principal?: Partial<OwnerPrincipal>;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export async function speechCall(
  operation: SpeechOperation,
  {
    body,
    query = {},
    id,
    principal,
    signal = new AbortController().signal,
    headers = {},
  }: SpeechRequest,
): Promise<Response> {
  const spec = operations[operation];
  if ('body' in spec && !Value.Check(spec.body, body)) {
    throw new Error(`The contract refuses this body of ${operation}`);
  }
  const { [operation]: handler } = await import('@/runtime/handlers/speech');
  const result = await handler({
    caller: {
      channel: 'web',
      principal: {
        ownerId: 'owner',
        kind: 'user',
        roles: new Set(),
        assurance: 'verified',
        ...principal,
      },
    },
    params: id === undefined ? {} : { id },
    body,
    query,
    headers,
    afterSeq: 0,
    idempotencyKey: undefined,
    signal,
  } as never);
  if (result.kind === 'error') {
    return Response.json({ error: result.error }, { status: result.status });
  }
  if (result.kind !== 'json') throw new Error(`${operation} answered ${result.kind}`);
  if (!Value.Check(spec.response.schema, result.body)) {
    throw new Error(`The answer of ${operation} is not the contract's`);
  }
  return Response.json(result.body, { status: result.status });
}

/** A recording of a few bytes, as `transcribe` takes it. */
export const RECORDING = {
  audio: Buffer.from([1, 2, 3]).toString('base64'),
  mimeType: 'audio/wav',
  fileName: 'test.wav',
};

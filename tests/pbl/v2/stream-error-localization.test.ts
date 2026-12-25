/**
 * #2400 — stream errors must keep their code so the client can localize them
 * instead of rendering whatever string the server sent.
 */
import { describe, expect, it } from 'vitest';

import {
  assertNotStreamError,
  localizeStreamError,
  PBLStreamError,
  refusedStream,
} from '@/components/scene-renderers/pbl/v2/use-instructor-stream';

const t = (key: string, options?: Record<string, unknown>) => {
  const table: Record<string, string> = {
    'pbl.v2.chat.emptyOutput': 'The character has nothing to say this turn. Please try again.',
    'errors.RATE_LIMITED': 'Too many requests.',
  };
  return table[key] ?? (options?.defaultValue as string | undefined) ?? key;
};

describe('#2400 — PBL stream error localization', () => {
  it('assertNotStreamError keeps the code on the thrown error', () => {
    let caught: unknown;
    try {
      assertNotStreamError({ type: 'error', code: 'STREAM_ERROR', message: 'boom' });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(PBLStreamError);
    expect((caught as PBLStreamError).code).toBe('STREAM_ERROR');
    expect((caught as Error).message).toBe('STREAM_ERROR: boom');
  });

  it('maps EMPTY_LLM_OUTPUT to the localized notice', () => {
    const err = new PBLStreamError('EMPTY_LLM_OUTPUT', 'EMPTY_LLM_OUTPUT: empty');
    expect(localizeStreamError(err, t)).toBe(
      'The character has nothing to say this turn. Please try again.',
    );
  });

  it('tells a known code by its sentence, and anything else by the general one of the screen', () => {
    expect(localizeStreamError(new PBLStreamError('RATE_LIMITED', 'RATE_LIMITED: 429'), t)).toBe(
      'Too many requests.',
    );
    for (const error of [new PBLStreamError('LLM_ERROR', 'LLM_ERROR: bad'), new Error('down')]) {
      expect(localizeStreamError(error, t)).toBe(t('pbl.v2.chat.emptyOutput'));
      expect(localizeStreamError(error, t, 'pbl.v2.submission.evalFailed')).toBe(
        'pbl.v2.submission.evalFailed',
      );
    }
  });

  it('takes the code of a request that was refused', async () => {
    const refused = await refusedStream(
      Response.json({ errorCode: 'PROVIDER_DISABLED', error: 'off' }, { status: 400 }),
    );
    expect(refused).toMatchObject({ code: 'PROVIDER_DISABLED' });
    expect((await refusedStream(new Response('<html>', { status: 502 }))).code).toBe(
      'STREAM_ERROR',
    );
  });
});

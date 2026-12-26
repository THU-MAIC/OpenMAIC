/** Speech that the Runtime serves is a service call of the page, with a refusal of the host as its answer. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { serviceCallRefusal } from '@/lib/server/service-calls/refusal';
import { resetServiceCallsForTests } from '@/lib/server/service-calls/registry';
import { withServiceCaller } from '@/lib/server/service-calls/scope';
import { courseHeader } from '@/lib/service-course';
import { RECORDING, speechCall } from '@/tests/helpers/speech-call';

import { REFUSAL, registerHost } from './_service';

beforeEach(() => {
  resetServiceCallsForTests();
  setDeploymentConfigForTests({
    layer: {
      source: 'deployment',
      config: {
        providers: {
          tts: { preset: 'openai-tts', apiKey: 'server-key', models: ['tts-1'] },
          asr: { preset: 'openai-whisper', apiKey: 'server-key', models: ['whisper-1'] },
        },
        slots: { tts: 'tts:tts-1', asr: 'asr:whisper-1' },
      },
    },
  } as never);
});
afterEach(() => resetServiceCallsForTests());

describe('a speech operation', () => {
  it.each([
    ['synthesizeSpeech', { text: 'Hello', voice: 'alloy' }, 'tts', 'speech'],
    ['transcribe', RECORDING, 'asr', 'transcription'],
  ] as const)('%s tells the host and passes its refusal on', async (...test) => {
    const [operation, body, kind, purpose] = test;
    const calls = registerHost(async () => REFUSAL);
    const error = await withServiceCaller({ ownerId: 'owner' }, () =>
      speechCall(operation, {
        body,
        // An owner that this very request created has the deployment's service only.
        principal: { assurance: 'minted' },
        headers: { ...courseHeader('course-1'), 'x-tenant': 'north' },
      }),
    ).catch((caught: unknown) => caught);

    expect(calls).toEqual([
      expect.objectContaining({ kind, purpose, ownerId: 'owner', courseId: 'course-1' }),
    ]);
    expect(calls[0].headers?.get('x-tenant')).toBe('north');
    expect(serviceCallRefusal(error)).toMatchObject({ code: REFUSAL.code, status: REFUSAL.status });
  });
});

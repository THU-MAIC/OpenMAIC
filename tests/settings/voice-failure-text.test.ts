import i18next, { type i18n } from 'i18next';
import { beforeAll, describe, expect, it } from 'vitest';

import { voiceFailureText } from '@/components/settings/voice-failure-text';
import { InvalidReferenceAudioError, ReferenceSampleError } from '@/lib/audio/wav-validate';
import enUS from '@/lib/i18n/locales/en-US.json';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';

const { settings, errors, voice } = enUS;
const generic = settings.voxcpmCloneSaveFailed;
let i18n: i18n;
beforeAll(async () => {
  i18n = i18next.createInstance();
  await i18n.init({
    lng: 'en-US',
    resources: { 'en-US': { translation: enUS } },
    interpolation: { escapeValue: false },
  });
});

const textOf = (error: unknown) =>
  voiceFailureText(i18n.t as never, error, 'settings.voxcpmCloneSaveFailed', { minSeconds: 10 });
const refused = (code: string, status = 502) =>
  new RuntimeApiError(status, code, 'The text of the server');
const lengthHint = settings.accountVoiceReferenceHint.replace('{{minSeconds}}', '10');

describe('what a voice that could not be made is told with', () => {
  it.each([
    ['QWEN_VC_REFERENCE_AUDIO_INVALID', lengthHint],
    ['ASR_INPUT_TOO_LARGE', voice.error.tooLarge],
    ['VOICE_SAMPLE_UNCLEAR', settings.voiceSampleUnclear],
    ['VOICE_SAMPLE_REJECTED', settings.voiceSampleRejected],
    ['QWEN_VC_VOICE_REJECTED', settings.voiceSampleRejected],
    ['VOICE_ACCOUNT_FULL', settings.voiceAccountFull],
    ['VOICE_ACCOUNT_UNVERIFIED', settings.voiceAccountUnverified],
    ['QWEN_VC_VOICE_PROCESSING', settings.voiceProcessing],
    ['QWEN_VC_RECLONE_REQUIRED', settings.qwenCloneRecloneRequired],
    ['CONFLICT', settings.voiceServiceChanged],
    ['RUNTIME_UNAVAILABLE', errors.RUNTIME_UNAVAILABLE],
    ['PROVIDER_AUTH_FAILED', errors.PROVIDER_AUTH_FAILED],
    ['PROVIDER_QUOTA_EXHAUSTED', errors.PROVIDER_QUOTA_EXHAUSTED],
    ['RATE_LIMITED', errors.RATE_LIMITED],
    ['QWEN_VC_CONFIG_MISSING', errors.MODEL_CONFIG_INVALID],
    ['QWEN_VC_ENDPOINT_INVALID', errors.INVALID_URL],
    ['QWEN_VC_TIMEOUT', errors.PROVIDER_UNREACHABLE],
    ['QWEN_VC_TRANSPORT_ERROR', errors.PROVIDER_UNREACHABLE],
    ['QWEN_VC_RESPONSE_JSON_INVALID', errors.UPSTREAM_ERROR],
    ['QWEN_VC_RESPONSE_VOICE_MISSING', errors.UPSTREAM_ERROR],
    ['QWEN_VC_VOICE_NOT_FOUND', errors.UPSTREAM_ERROR],
    ['GENERATION_FAILED', generic],
    ['INVALID_REQUEST', generic],
  ])('%s', (code, sentence) => {
    expect(textOf(refused(code))).toBe(sentence);
  });

  it.each([
    [401, errors.PROVIDER_AUTH_FAILED],
    [403, errors.PROVIDER_AUTH_FAILED],
    [429, errors.RATE_LIMITED],
    [503, errors.UPSTREAM_ERROR],
    [400, generic],
  ])('a bare refusal of the service with status %i', (status, sentence) => {
    expect(textOf(refused('QWEN_VC_HTTP_ERROR', status))).toBe(sentence);
  });

  it('a sample this browser refused, and a failure without a code', () => {
    expect(textOf(new InvalidReferenceAudioError(10))).toBe(lengthHint);
    expect(textOf(new ReferenceSampleError('VOICE_SAMPLE_TOO_LARGE', 'large'))).toBe(
      settings.voxcpmReferenceAudioLimitHint,
    );
    expect(textOf(new ReferenceSampleError('VOICE_SAMPLE_UNREADABLE', 'unreadable'))).toBe(
      settings.voiceSampleUnreadable,
    );
    expect(textOf(new TypeError('Failed to fetch'))).toBe(generic);
  });
});

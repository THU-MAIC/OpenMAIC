import { afterAll, beforeAll } from 'vitest';

import { TTS_PROVIDERS } from '@/lib/audio/constants';

/** The fixture's models: the voice is restricted to the first, the provider default. */
export const RESTRICTED_VOICE_MODEL = 'model-full';
export const OTHER_MODEL = 'model-basic';
export const RESTRICTED_VOICE = 'restricted';

/**
 * No built-in catalogue voice lists `compatibleModels` since OpenAI retired the
 * models Marin and Cedar needed (#2502). This adds such a voice, with two
 * models, to the OpenAI catalogue for the tests in the calling file, and puts
 * the catalogue back afterwards.
 */
export function useModelRestrictedOpenAIVoice(): void {
  const openai = TTS_PROVIDERS['openai-tts'];
  const saved = {
    models: openai.models,
    defaultModelId: openai.defaultModelId,
    voices: openai.voices,
  };
  beforeAll(() => {
    openai.models = [
      { id: RESTRICTED_VOICE_MODEL, name: 'Model Full' },
      { id: OTHER_MODEL, name: 'Model Basic' },
    ];
    openai.defaultModelId = RESTRICTED_VOICE_MODEL;
    openai.voices = [
      {
        id: RESTRICTED_VOICE,
        name: 'Restricted',
        language: 'en',
        gender: 'neutral',
        compatibleModels: [RESTRICTED_VOICE_MODEL],
      },
      ...saved.voices,
    ];
  });
  afterAll(() => {
    Object.assign(openai, saved);
  });
}

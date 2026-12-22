/**
 * Voices are offered and resolved against the model the tts slot speaks
 * with: a catalogue voice restricted to one model is neither offered nor
 * narrated with on another. The restricted voice is a test fixture.
 */
import { describe, expect, it } from 'vitest';

import { TTS_PROVIDERS, voiceServesModel } from '@/lib/audio/constants';
import { slotTTSProvidersConfig, ttsSelection } from '@/lib/audio/tts-selection';
import {
  getSelectableProvidersWithVoices,
  resolveAgentVoice,
  resolveNarratorVoiceBinding,
  resolveNarratorVoiceForGeneration,
} from '@/lib/audio/voice-resolver';
import { modelCapabilities, type EffectiveTarget } from '@/lib/model-settings/capabilities';
import type { AgentConfig } from '@/lib/orchestration/registry/types';

import { modelSettingsViewFor } from '../helpers/model-settings-view';
import {
  OTHER_MODEL,
  RESTRICTED_VOICE,
  RESTRICTED_VOICE_MODEL,
  useModelRestrictedOpenAIVoice,
} from '../helpers/model-restricted-tts-voice';

const target = (modelId?: string): EffectiveTarget => ({
  providerId: 'openai-tts',
  providerSource: 'workspace',
  presetId: 'openai-tts',
  registryId: 'openai-tts',
  ...(modelId ? { modelId } : {}),
});

const ids = (voices: Array<{ id: string }>) => voices.map((voice) => voice.id);

describe('the shipped OpenAI catalogue', () => {
  it('has no built-in models and none of the retired voices', () => {
    const openai = TTS_PROVIDERS['openai-tts'];
    expect(openai.models).toEqual([]);
    expect(openai.defaultModelId).toBe('');
    expect(ids(openai.voices)).not.toContain('marin');
    expect(ids(openai.voices)).not.toContain('cedar');
    const [offered] = getSelectableProvidersWithVoices(slotTTSProvidersConfig(target()));
    expect(ids(offered.voices)).toEqual(ids(openai.voices));
  });
});

describe('a voice restricted to one model', () => {
  useModelRestrictedOpenAIVoice();

  describe('voiceServesModel', () => {
    it('knows which models speak which voices', () => {
      expect(voiceServesModel('openai-tts', RESTRICTED_VOICE, OTHER_MODEL)).toBe(false);
      expect(voiceServesModel('openai-tts', RESTRICTED_VOICE, RESTRICTED_VOICE_MODEL)).toBe(true);
      // No model: the provider's default.
      expect(voiceServesModel('openai-tts', RESTRICTED_VOICE)).toBe(true);
      expect(voiceServesModel('openai-tts', 'alloy', OTHER_MODEL)).toBe(true);
      // Voices without a model list, clones and unknown providers: any model.
      expect(voiceServesModel('qwen-tts', 'a-clone-id', 'qwen3-tts-flash')).toBe(true);
      expect(voiceServesModel('custom-tts-x', 'v', 'm')).toBe(true);
    });
  });

  describe('the voices offered for selection', () => {
    it("offers only the voices the slot's model can speak, under that model", () => {
      const [openai] = getSelectableProvidersWithVoices(
        slotTTSProvidersConfig(target(OTHER_MODEL)),
      );
      expect(openai.providerId).toBe('openai-tts');
      expect(ids(openai.voices)).toContain('alloy');
      expect(ids(openai.voices)).not.toContain(RESTRICTED_VOICE);
      expect(openai.modelGroups.map((group) => group.modelId)).toEqual([OTHER_MODEL]);
      expect(ids(openai.modelGroups[0].voices)).not.toContain(RESTRICTED_VOICE);
    });

    it("offers them on the provider's default model when the slot names none", () => {
      const [openai] = getSelectableProvidersWithVoices(slotTTSProvidersConfig(target()));
      expect(ids(openai.voices)).toContain(RESTRICTED_VOICE);
      expect(openai.modelGroups.map((group) => group.modelId)).toEqual([RESTRICTED_VOICE_MODEL]);
    });
  });

  describe('a persisted voice the model cannot speak', () => {
    it('falls back to a compatible voice for narration and preview', () => {
      const onOther = modelCapabilities(
        modelSettingsViewFor({ tts: { registryId: 'openai-tts', modelId: OTHER_MODEL } }),
      );
      const selection = ttsSelection(onOther, {
        voice: RESTRICTED_VOICE,
        providerId: 'openai-tts',
        speed: 1,
      });
      expect(selection?.voice).toBe('alloy');
      expect(voiceServesModel('openai-tts', selection!.voice, OTHER_MODEL)).toBe(true);

      const onFull = modelCapabilities(
        modelSettingsViewFor({
          tts: { registryId: 'openai-tts', modelId: RESTRICTED_VOICE_MODEL },
        }),
      );
      expect(
        ttsSelection(onFull, { voice: RESTRICTED_VOICE, providerId: 'openai-tts', speed: 1 })
          ?.voice,
      ).toBe(RESTRICTED_VOICE);
    });

    it('does not bind the narrator or an agent to it', () => {
      const config = slotTTSProvidersConfig(target(OTHER_MODEL));
      expect(
        resolveNarratorVoiceBinding(
          { providerId: 'openai-tts', voiceId: RESTRICTED_VOICE },
          { providerId: 'openai-tts', voiceId: 'alloy' },
          config,
        ).voiceId,
      ).toBe('alloy');
      expect(
        resolveNarratorVoiceForGeneration('openai-tts', RESTRICTED_VOICE, config['openai-tts']),
      ).toBeUndefined();

      const providers = getSelectableProvidersWithVoices(config);
      const agent = { id: 'a1', role: 'student', name: 'A' } as AgentConfig;
      const resolved = resolveAgentVoice(agent, 0, providers, {
        a1: { providerId: 'openai-tts', voiceId: RESTRICTED_VOICE },
      });
      expect(resolved?.voiceId).not.toBe(RESTRICTED_VOICE);
      expect(voiceServesModel('openai-tts', resolved!.voiceId, OTHER_MODEL)).toBe(true);
    });
  });
});

describe('Gemini TTS voices on the tts slot', () => {
  const gemini = (modelId?: string): EffectiveTarget => ({
    providerId: 'gv',
    providerSource: 'workspace',
    presetId: 'google-tts',
    registryId: 'google-tts',
    ...(modelId ? { modelId } : {}),
  });

  it('offers the prebuilt Gemini voices under the slot model and narrates with Kore by default', () => {
    const [google] = getSelectableProvidersWithVoices(
      slotTTSProvidersConfig(gemini('gemini-2.5-flash-preview-tts')),
    );
    expect(google.providerId).toBe('google-tts');
    expect(ids(google.voices)).toEqual(expect.arrayContaining(['Kore', 'Puck', 'Zephyr']));
    expect(google.modelGroups.map((group) => group.modelId)).toEqual([
      'gemini-2.5-flash-preview-tts',
    ]);

    const capabilities = modelCapabilities(
      modelSettingsViewFor({
        tts: { registryId: 'google-tts', providerId: 'gv', presetId: 'google-tts' },
      }),
    );
    expect(ttsSelection(capabilities, { voice: '', providerId: '', speed: 1 })).toMatchObject({
      providerId: 'google-tts',
      voice: 'Kore',
    });
    expect(
      ttsSelection(capabilities, { voice: 'Puck', providerId: 'google-tts', speed: 1 }),
    ).toMatchObject({ voice: 'Puck' });
  });
});

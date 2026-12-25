import { describe, expect, it } from 'vitest';

import {
  assertNarratorVoiceCompatibility,
  collectNarratorVoiceCandidates,
  QWEN_VOICE_SETTINGS_URL,
  startRefusal,
} from '@/lib/server/generation/run/start';

describe('generation-start narrator voice validation', () => {
  it('refuses an incompatible voice before generation work and names it with a Settings link', () => {
    expect(() =>
      assertNarratorVoiceCompatibility(
        [{ providerId: 'qwen-tts', voiceId: 'qwen-tts-vc-old-id', name: 'Ada' }],
        undefined,
      ),
    ).toThrow('Ada');

    const refusal = startRefusal(
      (() => {
        try {
          assertNarratorVoiceCompatibility(
            [{ providerId: 'qwen-tts', voiceId: 'qwen-tts-vc-old-id', name: 'Ada' }],
            undefined,
          );
        } catch (error) {
          return error;
        }
        throw new Error('expected voice validation to refuse');
      })(),
    );
    expect(refusal).toMatchObject({
      code: 'QWEN_VC_RECLONE_REQUIRED',
      status: 400,
    });
    expect(refusal?.message).toContain(QWEN_VOICE_SETTINGS_URL);
  });

  it('passes a compatible voice through unchanged', () => {
    const candidate = {
      providerId: 'qwen-tts',
      voiceId: 'cosyvoice-v3.5-plus-new-id',
      name: 'Ada',
    } as const;
    expect(() => assertNarratorVoiceCompatibility([candidate], undefined)).not.toThrow();
    expect(candidate).toEqual({
      providerId: 'qwen-tts',
      voiceId: 'cosyvoice-v3.5-plus-new-id',
      name: 'Ada',
    });
  });

  it('checks every narrator candidate and refuses an incompatible later voice', () => {
    expect(() =>
      assertNarratorVoiceCompatibility(
        [
          { providerId: 'qwen-tts', voiceId: 'cosyvoice-v3.5-plus-first', name: 'Ada' },
          {
            providerId: 'qwen-tts',
            voiceId: 'qwen3-tts-vc-old-id',
            name: 'Bea',
            agentName: 'Bea narrator',
          },
        ],
        undefined,
      ),
    ).toThrow('Bea narrator');
  });

  it('allows a configured catalogue voice through the provider seam', () => {
    expect(() =>
      assertNarratorVoiceCompatibility(
        [{ providerId: 'qwen-tts', voiceId: 'deployment-voice', name: 'Configured' }],
        [{ id: 'deployment-voice' }],
      ),
    ).not.toThrow();
  });

  it('reports the voice id instead of the narrator name when no voice name matches', () => {
    const refusal = startRefusal(
      (() => {
        try {
          assertNarratorVoiceCompatibility(
            [
              {
                providerId: 'qwen-tts',
                voiceId: 'qwen-tts-vc-stale-clone',
                agentName: 'Teacher',
              },
            ],
            undefined,
          );
        } catch (error) {
          return error;
        }
        throw new Error('expected voice validation to refuse');
      })(),
    );
    expect(refusal?.code).toBe('QWEN_VC_RECLONE_REQUIRED');
    expect(refusal?.message).toContain(
      'Voice "qwen-tts-vc-stale-clone" bound to narrator "Teacher"',
    );
  });

  it('validates both preference and preset fallback voices in auto mode', () => {
    const target = {
      connection: {
        providerId: 'qwen-tts',
        modelId: 'cosyvoice-v3.5-plus',
        baseUrl: 'https://dashscope.aliyuncs.com',
        apiKey: 'test-key',
      },
      providerId: 'qwen-tts' as const,
      modelId: 'cosyvoice-v3.5-plus',
    };

    const candidates = collectNarratorVoiceCandidates({
      mode: 'auto',
      target,
      preference: {
        providerId: 'qwen-tts',
        voiceId: 'qwen-tts-vc-stale-global',
        name: 'Global Clone',
      },
      narrator: {
        name: 'Teacher',
        voiceConfig: {
          providerId: 'qwen-tts',
          voiceId: 'cosyvoice-v3.5-plus-preset',
          modelId: 'cosyvoice-v3.5-plus',
        },
      },
    });

    expect(candidates).toEqual([
      {
        providerId: 'qwen-tts',
        voiceId: 'qwen-tts-vc-stale-global',
        name: 'Global Clone',
        agentName: undefined,
      },
      {
        providerId: 'qwen-tts',
        voiceId: 'cosyvoice-v3.5-plus-preset',
        name: undefined,
        agentName: 'Teacher',
      },
    ]);
  });

  it('validates only the effective voice in preset mode and deduplicates auto mode', () => {
    const target = {
      connection: {
        providerId: 'qwen-tts',
        modelId: 'cosyvoice-v3.5-plus',
        baseUrl: 'https://dashscope.aliyuncs.com',
        apiKey: 'test-key',
      },
      providerId: 'qwen-tts' as const,
      modelId: 'cosyvoice-v3.5-plus',
    };

    expect(
      collectNarratorVoiceCandidates({
        mode: 'preset',
        target,
        preference: {
          providerId: 'qwen-tts',
          voiceId: 'qwen-tts-vc-unused-global',
          name: 'Unused Global',
        },
        narrator: {
          name: 'Teacher',
          voiceConfig: {
            providerId: 'qwen-tts',
            voiceId: 'cosyvoice-v3.5-plus-preset',
            modelId: 'cosyvoice-v3.5-plus',
          },
        },
      }),
    ).toEqual([
      {
        providerId: 'qwen-tts',
        voiceId: 'cosyvoice-v3.5-plus-preset',
        name: undefined,
        agentName: 'Teacher',
      },
    ]);

    expect(
      collectNarratorVoiceCandidates({
        mode: 'auto',
        target,
        preference: {
          providerId: 'qwen-tts',
          voiceId: 'cosyvoice-v3.5-plus-shared',
          name: 'Shared Clone',
        },
        narrator: {
          name: 'Teacher',
          voiceConfig: {
            providerId: 'qwen-tts',
            voiceId: 'cosyvoice-v3.5-plus-shared',
            modelId: 'cosyvoice-v3.5-plus',
          },
        },
      }),
    ).toHaveLength(1);
  });
});

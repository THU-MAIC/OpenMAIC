/**
 * A classic run is started with the outline review the learner chose: a
 * learner who asked to always review outlines confirms each one (`wait`);
 * any other run confirms its own outline on the server after a short pause
 * (`countdown`) and goes on whether or not a page is open.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const started = vi.hoisted(() => ({
  inputs: [] as Array<Record<string, unknown>>,
  ttsSelection: null as null | { providerId: string; voice: string; speed?: number },
  getVoiceProfile: vi.fn(),
}));
vi.mock('@/lib/generation-run-client/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/generation-run-client/api')>()),
  startGenerationRun: async (input: Record<string, unknown>) => {
    started.inputs.push(input);
    return { id: 'run-AAAAAAAAAAAAAAAA' };
  },
}));
vi.mock('@/lib/orchestration/registry/store', () => ({
  whenAgentRegistryLoaded: async () => true,
  useAgentRegistry: { getState: () => ({ getAgent: () => undefined }) },
}));
vi.mock('@/lib/audio/tts-selection', () => ({
  ttsSelection: () => started.ttsSelection,
}));
vi.mock('@/lib/storage/db', () => ({
  db: {
    voiceProfiles: {
      get: (id: string) => started.getVoiceProfile(id),
    },
  },
}));

import { startClassicRun } from '@/lib/generation-run-client/start';
import type { ModelCapabilities } from '@/lib/model-settings/capabilities';
import { useSettingsStore } from '@/lib/store/settings';
import { useUserProfileStore } from '@/lib/store/user-profile';

const start = () =>
  startClassicRun({
    requirement: 'Photosynthesis',
    materialIds: [],
    interactive: false,
    taskEngine: false,
    capabilities: {} as ModelCapabilities,
  });

beforeEach(() => {
  started.inputs = [];
  started.ttsSelection = null;
  started.getVoiceProfile.mockReset();
});
afterEach(() => {
  useSettingsStore.setState({ reviewOutlineEnabled: false });
});

describe('the outline review a classic run is started with', () => {
  it('lets the run confirm its own outline after a countdown when the learner does not review outlines', async () => {
    useSettingsStore.setState({ reviewOutlineEnabled: false });
    await start();
    expect(started.inputs).toHaveLength(1);
    expect(started.inputs[0]).toMatchObject({ outlineReview: 'countdown' });
  });

  it('waits for the learner when they asked to always review outlines', async () => {
    useSettingsStore.setState({ reviewOutlineEnabled: true });
    await start();
    expect(started.inputs[0]).toMatchObject({ outlineReview: 'wait' });
  });

  it('reads the setting when the run starts', async () => {
    useSettingsStore.setState({ reviewOutlineEnabled: true });
    await start();
    useSettingsStore.setState({ reviewOutlineEnabled: false });
    await start();
    expect(started.inputs.map((input) => input.outlineReview)).toEqual(['wait', 'countdown']);
  });

  it('falls back to the voice id when the voice profile cache rejects', async () => {
    started.ttsSelection = { providerId: 'qwen-tts', voice: 'qwen-tts-vc-old-id' };
    started.getVoiceProfile.mockRejectedValueOnce(new Error('IndexedDB unavailable'));

    await start();

    expect(started.inputs).toHaveLength(1);
    expect(started.inputs[0]).toMatchObject({
      voice: {
        providerId: 'qwen-tts',
        voiceId: 'qwen-tts-vc-old-id',
        name: 'qwen-tts-vc-old-id',
      },
    });
  });
});

describe('the profile a classic run is started with', () => {
  it('is empty only once the one on the server has been read', async () => {
    const empty = { nickname: '', avatar: '', bio: '' };
    await start();
    useUserProfileStore.setState({ ownerCopy: { owner: 'o', saved: { seq: 1, values: empty } } });
    await start();
    useUserProfileStore.setState({ ownerCopy: undefined });
    expect(started.inputs.map((input) => input.learnerProfile)).toEqual([undefined, {}]);
  });
});

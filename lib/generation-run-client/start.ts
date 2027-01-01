/**
 * Start a classic generation as a server-side run from the run input the
 * composer describes, with the materials it already uploaded (and the server
 * extracted) since they were attached. The server resolves every model and provider; the browser sends
 * the learner's choices only (agents, learner profile, narrator voice).
 */
import { ttsSelection } from '@/lib/audio/tts-selection';
import { db } from '@/lib/device-storage/database';
import type { ModelCapabilities } from '@/lib/model-settings/capabilities';
import { useAgentRegistry, whenAgentRegistryLoaded } from '@/lib/orchestration/registry/store';
import { useSettingsStore } from '@/lib/store/settings';
import { useUserProfileStore } from '@/lib/store/user-profile';

import { startGenerationRun, type StartRunInput } from './api';

/** A start refused before anything was submitted; `reason` is the translation key that says why. */
export class RunStartRefusedError extends Error {
  constructor(
    readonly reason:
      | 'generation.customAgentsUnavailable'
      | 'generation.modelSettingsUnavailable'
      | 'toolbar.materialUnavailable',
    readonly values: Record<string, string | number> = {},
  ) {
    super(reason);
    this.name = 'RunStartRefusedError';
  }
}

/** The agents the course is taught by, as the learner selected them. */
export async function selectedRunAgents(): Promise<StartRunInput['agents']> {
  // The owner's custom agents come from the server: wait for them (with a
  // bound) before the selection is read, or a custom agent would be dropped
  // as unknown.
  const agentsKnown = await whenAgentRegistryLoaded();
  const settings = useSettingsStore.getState();
  const registry = useAgentRegistry.getState();
  if (
    settings.agentMode !== 'auto' &&
    !agentsKnown &&
    settings.agentSelectionIsUserSet &&
    settings.selectedAgentIds.some((id) => !registry.getAgent(id))
  ) {
    throw new RunStartRefusedError('generation.customAgentsUnavailable');
  }
  // Generated agents belong to the course they were generated for.
  const presetIds = settings.selectedAgentIds.filter((id) => {
    const agent = registry.getAgent(id);
    return !!agent && !agent.isGenerated;
  });
  // An empty preset selection is the default presets (the run resolves them).
  return settings.agentMode === 'auto'
    ? { mode: 'auto', presetAgentIds: presetIds }
    : { mode: 'preset', agentIds: presetIds };
}

/** The learner's narrator voice for the tts slot's provider, when the server narrates. */
export function selectedRunVoice(capabilities: ModelCapabilities): StartRunInput['voice'] {
  const selection = ttsSelection(capabilities);
  if (!selection || selection.providerId === 'browser-native-tts' || !selection.voice) {
    return undefined;
  }
  return {
    providerId: selection.providerId,
    voiceId: selection.voice,
    ...(selection.speed ? { speed: selection.speed } : {}),
  };
}

async function resolveVoiceProfileName(voiceId: string): Promise<string> {
  try {
    return (await db.voiceProfiles.get(voiceId))?.name ?? voiceId;
  } catch {
    return voiceId;
  }
}

export async function startClassicRun(input: {
  requirement: string;
  /** The composer's ready materials (uploaded and extracted), in bundle order. */
  materialIds: readonly string[];
  interactive: boolean;
  taskEngine?: boolean;
  capabilities: ModelCapabilities;
}): Promise<{ id: string }> {
  const agents = await selectedRunAgents();
  const materialIds = [...input.materialIds];

  const profile = useUserProfileStore.getState();
  const learnerProfile =
    // Empty here says that there is nothing to know, once the server's has been read.
    profile.nickname || profile.bio || profile.ownerCopy?.saved
      ? {
          ...(profile.nickname ? { nickname: profile.nickname } : {}),
          ...(profile.bio ? { bio: profile.bio } : {}),
        }
      : undefined;
  const selectedVoice = selectedRunVoice(input.capabilities);
  const voice =
    selectedVoice?.providerId === 'qwen-tts'
      ? {
          ...selectedVoice,
          name: await resolveVoiceProfileName(selectedVoice.voiceId),
        }
      : selectedVoice;
  const settings = useSettingsStore.getState();

  return startGenerationRun({
    requirement: input.requirement,
    materialIds,
    interactive: input.interactive,
    taskEngine: input.taskEngine ?? false,
    agents,
    ...(learnerProfile ? { learnerProfile } : {}),
    ...(voice ? { voice } : {}),
    // The learner who asked to always review outlines confirms each one; any
    // other run confirms its own outline on the server after a short pause
    // (unless the learner opens the review in it), whether or not a page is
    // open.
    outlineReview: settings.reviewOutlineEnabled ? 'wait' : 'countdown',
  });
}

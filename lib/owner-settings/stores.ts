/**
 * The learner's profile and settings stores as the Runtime contract names
 * their values, and the calls that read and save them. The web server forwards
 * these under `/api/v1`.
 */
import { isEqual, pick, sortBy } from 'lodash';

import type { TTSProviderId } from '@/lib/audio/types';
import type { AgentVoiceOverrides } from '@/lib/audio/voice-resolver';
import { useAgentRegistry } from '@/lib/orchestration/registry/store';
import {
  PERSON_FIELDS,
  PLAYBACK_SPEEDS,
  useSettingsStore,
  type PersonPreferences,
  type SettingsState,
} from '@/lib/store/settings';
import { AVATAR_OPTIONS, useUserProfileStore } from '@/lib/store/user-profile';
import {
  createRuntimeClient,
  type Preferences,
  type Profile,
} from '@/runtime/contract/generated/sdk';

import type { OwnerValuesStore } from './sync';

// No token: the web server resolves the owner from the page's own identity.
const runtime = createRuntimeClient({
  baseUrl: '/api',
  fetch: (url, init) => fetch(url, { ...init, credentials: 'include', cache: 'no-store' }),
});

/** Limits of the contract. Beyond them a value stays in this browser. */
const MAX_ID_LENGTH = 256;
const MAX_AGENT_IDS = 50;
const MAX_AGENT_VOICES = 500;

type ProfileValues = Omit<Profile, 'seq'>;

export const profileStore: OwnerValuesStore<ProfileValues> = {
  resource: 'profile',
  defaults: { nickname: '', avatar: '', bio: '' },
  read: () => {
    const { nickname, avatar, bio } = useUserProfileStore.getState();
    // The first avatar is the one of whoever chose none.
    return { nickname, avatar: avatar === AVATAR_OPTIONS[0] ? '' : avatar, bio };
  },
  copy: () => useUserProfileStore.getState().ownerCopy,
  write: (values, fields, ownerCopy) => {
    const taken = pick(values, fields);
    useUserProfileStore.setState({
      ...taken,
      ...(taken.avatar === '' ? { avatar: AVATAR_OPTIONS[0] } : {}),
      ownerCopy,
    });
  },
  reset: () =>
    useUserProfileStore.setState({
      nickname: '',
      avatar: AVATAR_OPTIONS[0],
      bio: '',
      ownerCopy: undefined,
    }),
  subscribe: (listener) => useUserProfileStore.subscribe(listener),
  fetch: async () => {
    const { seq, nickname, avatar, bio } = await runtime.getProfile();
    return {
      seq,
      values: { nickname, avatar: avatar === AVATAR_OPTIONS[0] ? '' : avatar, bio },
    };
  },
  send: (idempotencyKey, change, expectedSeq) =>
    runtime.updateProfile({ idempotencyKey, body: { ...change, expectedSeq } }),
};

const defaultSettings = useSettingsStore.getInitialState();

const isGenerated = (id: string) => !!useAgentRegistry.getState().getAgent(id)?.isGenerated;

/**
 * What the user chose about who teaches, or nothing: opening a course selects
 * its own agents, which is no choice. While they stand in for the user's
 * preset agents, those are the choice.
 */
function chosenAgents(settings: SettingsState): PersonPreferences['agents'] {
  const preset = (chosen: string[]): PersonPreferences['agents'] => {
    const { getAgent, customAgentsLoaded } = useAgentRegistry.getState();
    // An agent this page does not know is left over from a course, unless it
    // was saved before or the owner's own agents are still being read.
    const saved = settings.ownerCopy?.saved?.values.agents?.ids ?? [];
    const isUnknown = (id: string) => !getAgent(id) && !saved.includes(id);
    if (!customAgentsLoaded && chosen.some(isUnknown)) return undefined;
    const ids = chosen.filter((id) => !isGenerated(id) && !isUnknown(id)).slice(0, MAX_AGENT_IDS);
    return ids.length > 0 ? { mode: 'preset', ids } : undefined;
  };
  if (!settings.agentSelectionIsUserSet) return preset(settings.presetAgentChoice);
  // The agents of an `auto` selection are those of the course it was made in.
  return settings.agentMode === 'auto' ? { mode: 'auto' } : preset(settings.selectedAgentIds);
}

/** The settings with `choice` in place of the user's own; a course's agents keep teaching it. */
function withChosenAgents(
  settings: SettingsState,
  choice: PersonPreferences['agents'],
): Partial<SettingsState> {
  const ofCourse = settings.selectedAgentIds.some(isGenerated);
  if (choice?.mode === 'preset') {
    const ids = choice.ids ?? defaultSettings.selectedAgentIds;
    return ofCourse
      ? { agentMode: 'auto', agentSelectionIsUserSet: false, presetAgentChoice: ids }
      : {
          agentMode: 'preset',
          selectedAgentIds: ids,
          agentSelectionIsUserSet: true,
          presetAgentChoice: [],
        };
  }
  if (ofCourse) return { presetAgentChoice: [] };
  return choice
    ? {
        agentMode: 'auto',
        selectedAgentIds: [],
        agentSelectionIsUserSet: true,
        presetAgentChoice: [],
      }
    : pick(defaultSettings, [
        'agentMode',
        'selectedAgentIds',
        'agentSelectionIsUserSet',
        'presetAgentChoice',
      ]);
}

const fits = (id: string) => id.length > 0 && id.length <= MAX_ID_LENGTH;

function narrator(settings: SettingsState): PersonPreferences['voice'] {
  const { ttsVoice, ttsVoiceProviderId, ttsVoiceAccount } = settings;
  // Deleting the chosen voice leaves an empty one.
  if (!ttsVoice || (ttsVoice === defaultSettings.ttsVoice && !ttsVoiceProviderId)) return null;
  if (![ttsVoice, ttsVoiceProviderId, ttsVoiceAccount ?? ' '].every(fits)) return undefined;
  return {
    providerId: ttsVoiceProviderId,
    voiceId: ttsVoice,
    ...(ttsVoiceAccount ? { account: ttsVoiceAccount } : {}),
  };
}

function agentVoices(overrides: AgentVoiceOverrides): PersonPreferences['agentVoices'] {
  const voices = Object.entries(overrides)
    .filter(([agentId, { providerId, voiceId }]) => [agentId, providerId, voiceId].every(fits))
    .slice(-MAX_AGENT_VOICES)
    .map(([agentId, { providerId, modelId, voiceId }]) => ({
      agentId,
      providerId,
      ...(modelId ? { modelId } : {}),
      voiceId,
    }));
  return sortBy(voices, 'agentId');
}

const readSettings = (settings: SettingsState): PersonPreferences => ({
  voice: narrator(settings),
  speechSpeed: settings.ttsSpeed,
  speechInputLanguage: settings.asrLanguage,
  reviewOutline: settings.reviewOutlineEnabled,
  autoConfirmAnswer: settings.autoConfirmRecommendedAnswer,
  autoPlayLecture: settings.autoPlayLecture,
  playbackSpeed: settings.playbackSpeed,
  agents: chosenAgents(settings),
  autoAgentCount: settings.autoAgentCount,
  agentVoices: agentVoices(settings.agentVoiceOverrides),
});

/** What the store holds for `field` of `values`. */
const toSettings: {
  [Field in keyof PersonPreferences]-?: (
    values: PersonPreferences,
    settings: SettingsState,
  ) => Partial<SettingsState>;
} = {
  voice: ({ voice }) => ({
    ttsVoice: voice?.voiceId ?? defaultSettings.ttsVoice,
    ttsVoiceProviderId: voice?.providerId ?? defaultSettings.ttsVoiceProviderId,
    ttsVoiceAccount: voice?.account,
  }),
  speechSpeed: (values) => ({ ttsSpeed: values.speechSpeed }),
  speechInputLanguage: (values) => ({ asrLanguage: values.speechInputLanguage }),
  reviewOutline: (values) => ({ reviewOutlineEnabled: values.reviewOutline }),
  autoConfirmAnswer: (values) => ({ autoConfirmRecommendedAnswer: values.autoConfirmAnswer }),
  autoPlayLecture: ({ autoPlayLecture }) => ({ autoPlayLecture }),
  playbackSpeed: (values) => ({
    playbackSpeed: values.playbackSpeed as SettingsState['playbackSpeed'],
  }),
  agents: ({ agents }, settings) => withChosenAgents(settings, agents),
  autoAgentCount: ({ autoAgentCount }) => ({ autoAgentCount }),
  agentVoices: (values) => ({
    agentVoiceOverrides: Object.fromEntries(
      (values.agentVoices ?? []).map(({ agentId, providerId, ...voice }) => [
        agentId,
        { providerId: providerId as TTSProviderId, ...voice },
      ]),
    ),
  }),
};

const defaultPreferences = readSettings(defaultSettings);

/** The server's preferences as this store can hold them, the defaults filled in. */
function fromServer({ seq, agentMode, agentIds, voice, ...stored }: Preferences) {
  const values: PersonPreferences = { ...defaultPreferences, ...stored };
  const speed = values.playbackSpeed!;
  values.playbackSpeed = sortBy(PLAYBACK_SPEEDS, (tier) => Math.abs(tier - speed))[0];
  // The store has no model for the narrator: the speech slot names it.
  if (voice) {
    const { modelId: _modelId, ...rest } = voice;
    values.voice = rest;
  }
  if (agentMode === 'preset') {
    values.agents = {
      mode: 'preset',
      ids: agentIds?.length ? agentIds : defaultSettings.selectedAgentIds,
    };
  } else if (agentMode) {
    values.agents = { mode: agentMode };
  }
  values.agentVoices = agentVoices(
    toSettings.agentVoices(values, defaultSettings).agentVoiceOverrides!,
  );
  return { seq, values };
}

export const preferencesStore: OwnerValuesStore<PersonPreferences> = {
  resource: 'preferences',
  defaults: defaultPreferences,
  read: () => readSettings(useSettingsStore.getState()),
  copy: () => useSettingsStore.getState().ownerCopy,
  write: (values, fields, ownerCopy) =>
    useSettingsStore.setState((settings) =>
      Object.assign({ ownerCopy }, ...fields.map((field) => toSettings[field](values, settings))),
    ),
  reset: () =>
    useSettingsStore.setState((settings) => ({
      ...pick(defaultSettings, PERSON_FIELDS),
      ttsVoiceAccount: undefined,
      ...withChosenAgents(settings, undefined),
      ownerCopy: undefined,
    })),
  subscribe: (listener) => {
    const stops = [
      useSettingsStore.subscribe((now, before) => {
        if (!isEqual(pick(now, PERSON_FIELDS), pick(before, PERSON_FIELDS))) listener();
      }),
      // Which of the chosen agents are the user's is known once they are read.
      useAgentRegistry.subscribe((now, before) => {
        if (now.customAgentsLoaded !== before.customAgentsLoaded) listener();
      }),
    ];
    return () => stops.forEach((stop) => stop());
  },
  fetch: async () => fromServer(await runtime.getPreferences()),
  send: (idempotencyKey, { agents, ...change }, baseSeq) =>
    runtime.updatePreferences({
      idempotencyKey,
      body: {
        ...change,
        ...(agents ? { agentMode: agents.mode } : {}),
        ...(agents?.ids ? { agentIds: agents.ids } : {}),
        // Only the first ones: after that the last change of a setting wins.
        ...(baseSeq === 0 ? { expectedSeq: 0 } : {}),
      },
    }),
};

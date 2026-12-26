'use client';

import { useSyncExternalStore } from 'react';
import { TTS_PROVIDERS } from '@/lib/audio/constants';
import type { AccountVoice, BuiltInTTSProviderId } from '@/lib/audio/types';
import {
  savedVoiceIsAvailable,
  voiceAccountFor,
  type AccountVoiceCatalogue,
} from '@/lib/audio/voice-account';
import { speechErrorCode, speechRuntime } from '@/lib/speech-client';
import { db } from '@/lib/device-storage/database';
import { deviceOwnerKey } from '@/lib/device-storage/owner-key';
import {
  findSlot,
  modelSettingsClient,
  type ModelSettingsView,
  type TargetView,
} from '@/lib/model-settings/client';
import { useModelSettingsView } from '@/lib/model-settings/use-model-settings';
import { useSettingsStore } from '@/lib/store/settings';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';

interface AccountVoiceList {
  voices: AccountVoice[];
  catalogue?: AccountVoiceCatalogue;
  /** Roster bindings this service can try while its account catalogue is unavailable. */
  unverifiedProviderId?: string;
  canDeleteRemote: boolean;
  loading: boolean;
  /** The code of the failure. */
  error: string | null;
}

const empty: AccountVoiceList = { voices: [], canDeleteRemote: false, loading: false, error: null };
let observedLists = 0;

function ownerChanged() {
  modelSettingsClient.adopt(null);
  void modelSettingsClient.load({ fresh: true });
}

async function missingPreference(
  providerId: string,
  scope: string | undefined,
  voices: AccountVoice[],
  catalogue?: AccountVoiceCatalogue,
) {
  const { ttsVoice, ttsVoiceAccount, ttsVoiceProviderId } = useSettingsStore.getState();
  if (
    !scope ||
    ttsVoiceAccount !== scope ||
    ttsVoiceProviderId !== providerId ||
    voices.some((voice) => voice.id === ttsVoice)
  )
    return;
  // MiniMax publishes newly cloned voices only after their first synthesis.
  const local = await db.voiceProfiles.get(ttsVoice).catch(() => undefined);
  if (
    local?.kind === 'clone' &&
    local.providerId === providerId &&
    local.accountScope === scope &&
    savedVoiceIsAvailable(local, catalogue)
  )
    return;
  return ttsVoice;
}

async function fetchAccountList(target: TargetView, revision: number, signal: AbortSignal) {
  const { voices, canDelete } = await speechRuntime.listVoices(
    { provider: target.registryId, service: target.providerId, expectedSeq: revision },
    { signal },
  );
  return {
    voices: voices.map(({ canDelete: canDeleteRemote, ...voice }) => ({
      ...voice,
      ...(canDeleteRemote === undefined ? {} : { canDeleteRemote }),
    })),
    canDeleteRemote: canDelete,
  };
}

function createVoiceList(view?: ModelSettingsView, target?: TargetView, canList = false) {
  const initial =
    canList && target && !target.voices?.length
      ? { ...empty, unverifiedProviderId: target.registryId }
      : empty;
  let snapshot: AccountVoiceList = initial;
  let request: AbortController | undefined;
  const listeners = new Set<() => void>();

  function publish(next: AccountVoiceList) {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  async function runRefresh(allowUnverifiedRoster = false) {
    if (!view || !target || listeners.size === 0 || modelSettingsClient.getState().view !== view)
      return;
    request?.abort();
    const requestedAt = Date.now();
    const controller = (request = new AbortController());
    const current = () =>
      !controller.signal.aborted && modelSettingsClient.getState().view === view;
    const unverifiedProviderId =
      allowUnverifiedRoster && canList && !target.voices?.length
        ? target.registryId
        : snapshot.unverifiedProviderId;
    publish({
      ...snapshot,
      ...(unverifiedProviderId ? { unverifiedProviderId } : {}),
      canDeleteRemote: false,
      loading: true,
      error: null,
    });
    try {
      const [body] = await Promise.all([
        canList
          ? fetchAccountList(target, view.revision ?? 0, controller.signal)
          : { voices: [], canDeleteRemote: false },
        deviceOwnerKey(),
      ]);
      if (!current()) return;
      const voices: AccountVoice[] = target.voices?.length ? [] : body.voices;
      const account =
        !target.voices?.length && body.canDeleteRemote ? voiceAccountFor(view) : undefined;
      const provider = TTS_PROVIDERS[target.registryId as BuiltInTTSProviderId];
      // Providers whose paginated listing is authoritative can rule out deleted local labels.
      const catalogue =
        account && provider?.accountVoiceCatalogueComplete
          ? { providerId: target.registryId, requestedAt, ids: new Set(voices.map((v) => v.id)) }
          : undefined;
      if (account) {
        const missing = await missingPreference(
          target.registryId,
          account.scope,
          voices,
          catalogue,
        );
        if (!current()) return;
        account.missingVoice = missing;
      }
      publish({
        voices,
        catalogue,
        canDeleteRemote: body.canDeleteRemote,
        loading: false,
        error: null,
      });
      return voices;
    } catch (error) {
      if (current()) {
        // A transient outage can leave a voice playing. A refused or changed account drops its rows.
        const status = error instanceof RuntimeApiError ? error.status : undefined;
        const temporary = status === undefined || status >= 500 || status === 408 || status === 429;
        publish({
          ...(temporary ? snapshot : empty),
          canDeleteRemote: false,
          loading: false,
          error: speechErrorCode(error) ?? 'UNKNOWN',
        });
      }
    }
  }

  const refresh = () => runRefresh(false);
  const refreshForRoster = () => runRefresh(true);

  return {
    refresh,
    refreshForRoster,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        if (++observedLists === 1) window.addEventListener('auth-change', ownerChanged);
        void refresh();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          if (--observedLists === 0) window.removeEventListener('auth-change', ownerChanged);
          request?.abort();
          snapshot = initial;
        }
      };
    },
  };
}

const inactive = createVoiceList();
// Only mounted readers share results. A new settings view (including a key
// revision or an owner change) gets a fresh list, even for the same preset.
const lists = new WeakMap<ModelSettingsView, ReturnType<typeof createVoiceList>>();

function canListWorkspaceVoices(view: ModelSettingsView, tts: TargetView): boolean {
  const key = view.providers.find((p) => p.id === tts.providerId && p.source === 'workspace')?.key;
  return tts.providerSource === 'workspace' && !!key?.set && !key.unreadable;
}

function listFor(view: ModelSettingsView | null) {
  if (!view) return inactive;
  const tts = findSlot(view, 'tts')?.effective;
  if (
    tts?.status !== 'assigned' ||
    !TTS_PROVIDERS[tts.registryId as BuiltInTTSProviderId]?.supportsAccountVoices
  )
    return inactive;
  const canList = canListWorkspaceVoices(view, tts);
  // A shared service needs only the identity read, and only to resolve a private preference.
  if (!canList && !useSettingsStore.getState().ttsVoiceAccount) return inactive;
  let list = lists.get(view);
  if (!list) {
    list = createVoiceList(view, tts, canList);
    lists.set(view, list);
  }
  return list;
}

function hasUnseenRosterVoice(
  agents: readonly { voiceConfig?: { providerId?: string; voiceId?: string } }[],
  providerId: BuiltInTTSProviderId,
  voices: readonly AccountVoice[],
): boolean {
  const provider = TTS_PROVIDERS[providerId];
  if (!provider?.supportsAccountVoices) return false;
  return agents.some((agent) => {
    const voice = agent.voiceConfig;
    const id = voice?.voiceId?.trim();
    return (
      !!id &&
      voice?.providerId === providerId &&
      !provider.voices.some((preset) => preset.id === id) &&
      !voices.some((entry) => entry.id === id)
    );
  });
}

/** Refresh the currently observed personal account voice list, if any. */
export function refreshActiveAccountVoices(): Promise<AccountVoice[] | undefined> | undefined {
  const view = modelSettingsClient.getState().view;
  if (!view) return;
  const tts = findSlot(view, 'tts')?.effective;
  if (
    tts?.status !== 'assigned' ||
    tts.voices?.length ||
    !TTS_PROVIDERS[tts.registryId as BuiltInTTSProviderId]?.supportsAccountVoices ||
    !canListWorkspaceVoices(view, tts)
  )
    return;
  return lists.get(view)?.refresh();
}

/**
 * Refresh the personal account voice list when a server roster update binds a
 * voice not yet in the loaded catalogue, retaining the binding while the lookup runs.
 */
export function refreshAccountVoicesForRoster(
  agents: readonly { voiceConfig?: { providerId?: string; voiceId?: string } }[],
): Promise<AccountVoice[] | undefined> | undefined {
  const view = modelSettingsClient.getState().view;
  if (!view) return;
  const tts = findSlot(view, 'tts')?.effective;
  if (tts?.status !== 'assigned' || tts.voices?.length || !canListWorkspaceVoices(view, tts))
    return;
  const list = lists.get(view);
  if (!list) return;
  if (
    !hasUnseenRosterVoice(agents, tts.registryId as BuiltInTTSProviderId, list.getSnapshot().voices)
  )
    return;
  return list.refreshForRoster();
}

/** The active workspace credential's discovered voices, shared by settings and voice pickers. */
export function useAccountVoices(enabled = true) {
  const view = useModelSettingsView();
  const list = enabled ? listFor(view) : inactive;
  const state = useSyncExternalStore(list.subscribe, list.getSnapshot, () => empty);
  const target = enabled && view ? findSlot(view, 'tts')?.effective : undefined;
  const provider =
    target?.status === 'assigned'
      ? TTS_PROVIDERS[target.registryId as BuiltInTTSProviderId]
      : undefined;
  // set_roster validates the saved binding; preserve deployment bindings that
  // cannot be rediscovered from a personal catalogue or recognized by prefix.
  const unverifiedProviderId =
    target?.status === 'assigned' &&
    target.providerSource === 'deployment' &&
    provider?.allowUnverifiedDeploymentRosterVoices &&
    !target.voices?.length
      ? target.registryId
      : state.unverifiedProviderId;
  return { ...state, ...(unverifiedProviderId && { unverifiedProviderId }), refresh: list.refresh };
}

'use client';

import type {
  DiscussionPlaybackEvent,
  PlayAttempt,
  PlayDiagnostic,
  PlayFailure,
  PlaybackCancellation,
} from '@/lib/audio/discussion-playback-event';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSettingsStore } from '@/lib/store/settings';
import { useTTSSelection } from '@/lib/audio/use-tts-selection';
import { useAccountVoices } from '@/lib/audio/use-account-voices';
import { slotTTSProvidersConfig } from '@/lib/audio/tts-selection';
import { useBrowserTTS } from '@/lib/hooks/use-browser-tts';
import { useBrowserVoices } from '@/lib/audio/use-browser-voices';
import {
  resolveAgentVoice,
  resolveNarratorVoiceBinding,
  narratorVoiceAfterMissingClone,
  getSelectableProvidersWithVoices,
  type ResolvedVoice,
} from '@/lib/audio/voice-resolver';
import { isTTSProviderEnabled } from '@/lib/audio/provider-enablement';
import {
  getDiscussionAudioElement,
  releaseDiscussionAudioLine,
} from '@/lib/audio/discussion-audio';
import { useAllVoiceProfiles } from '@/lib/audio/voxcpm-voices';
import { resolveAgentVoiceOptions } from '@/lib/audio/agent-voice';
import type { AgentConfig } from '@/lib/orchestration/registry/types';
import type { TTSProviderId } from '@/lib/audio/types';
import type { AudioIndicatorState } from '@/components/roundtable/audio-indicator';
import { useI18n } from '@/lib/hooks/use-i18n';
import { resolveTTSModelForVoice } from '@/lib/audio/constants';
import { splitNarrationText } from '@/lib/audio/tts-utils';
import { isVoiceUnavailableCode } from '@/lib/audio/provider-error';
import { toast } from 'sonner';
import {
  isVoiceBindingUnavailable,
  markVoiceBindingNoticeShown,
  markVoiceBindingUnavailable,
  voiceBindingKey,
} from '@/lib/audio/unavailable-voice-bindings';

function playFailure(error: unknown): PlayFailure {
  switch ((error as { name?: unknown } | null)?.name) {
    case 'NotAllowedError':
      return 'not_allowed';
    case 'AbortError':
      return 'abort';
    case 'NotSupportedError':
      return 'not_supported';
    default:
      return 'other';
  }
}

interface DiscussionTTSOptions {
  /** Hold the teaching playhead at a failed chunk until the learner retries or stops. */
  resumableNarration?: boolean;
  enabled: boolean;
  agents: AgentConfig[];
  /** Optional observer; failures must never affect playback. */
  onPlayDiagnostic?: (event: PlayDiagnostic) => void;
  onPlaybackEvent?: (event: DiscussionPlaybackEvent) => void;
  /** Optional host attribution, copied into a nested request metadata field. Never changes synthesis options. */
  requestMetadata?: (segment: {
    messageId: string;
    partId: string;
    agentId: string | null;
  }) => Readonly<Record<string, string>> | undefined;
  onAudioStateChange?: (agentId: string | null, state: AudioIndicatorState) => void;
}

interface NarrationChunk {
  chunkIndex: number;
  chunkCount: number;
}

export interface FailedNarration extends NarrationChunk {
  messageId: string;
  partId: string;
  agentId: string | null;
}

interface QueueItem {
  requestMetadata?: Readonly<Record<string, string>>;
  messageId: string;
  partId: string;
  text: string;
  agentId: string | null;
  providerId: TTSProviderId;
  modelId?: string;
  voiceId: string;
  /** Set only on a substitute, for a single notice when the learner reaches it. */
  fallbackFor?: string;
  chunk?: NarrationChunk;
}

interface PreparedSegment {
  /** The original queue entry and the voice actually sent for synthesis. */
  queued: QueueItem;
  item: QueueItem;
  controller: AbortController;
  // A prefetched failure is handled when its segment reaches the playback head.
  result: Promise<{ audioUrl: string } | { error: unknown }>;
}

export function useDiscussionTTS({
  enabled,
  agents,
  onAudioStateChange,
  onPlaybackEvent,
  requestMetadata,
  onPlayDiagnostic,
  resumableNarration = false,
}: DiscussionTTSOptions) {
  const { locale, t } = useI18n();
  // The tts slot's provider (the only one the server synthesizes with) and
  // the user's voice for it.
  const ttsSelectionValue = useTTSSelection();
  const { unverifiedProviderId, catalogue } = useAccountVoices();
  const accountScope = ttsSelectionValue?.accountScope;
  const ttsProvidersConfig = useMemo(
    () => ttsSelectionValue?.providersConfig ?? slotTTSProvidersConfig(null),
    [ttsSelectionValue],
  );
  const ttsSpeed = useSettingsStore((s) => s.ttsSpeed);
  // A learner can silence the teaching playhead with either the speaker or the volume slider.
  const ttsMuted = useSettingsStore((s) => s.ttsMuted || (resumableNarration && s.ttsVolume === 0));
  const ttsVolume = useSettingsStore((s) => s.ttsVolume);
  const playbackSpeed = useSettingsStore((s) => s.playbackSpeed);
  const playbackSettings = { playbackSpeed, ttsMuted, ttsVolume, ttsSpeed, locale, accountScope };
  const playbackSettingsRef = useRef(playbackSettings);
  playbackSettingsRef.current = playbackSettings;
  // Global lecture voice — used as fallback for teacher agent
  const globalTtsProviderId = (ttsSelectionValue?.providerId ??
    'browser-native-tts') as TTSProviderId;
  const globalTtsVoice = ttsSelectionValue?.voice ?? 'default';
  const agentVoiceOverrides = useSettingsStore((s) => s.agentVoiceOverrides);
  const { profiles: voiceProfiles } = useAllVoiceProfiles(catalogue);

  const queueRef = useRef<QueueItem[]>([]);
  const isPlayingRef = useRef(false);
  const currentItemRef = useRef<QueueItem | null>(null);
  const prefetchedRef = useRef<PreparedSegment | null>(null);
  const prefetchNextRef = useRef<() => void>(() => {});
  const finishAudioRef = useRef<
    ((failure?: 'play' | 'media', reason?: DiscussionPlaybackEvent['failureReason']) => void) | null
  >(null);
  const failedRef = useRef<{ item: QueueItem; prepared: boolean } | null>(null);
  const [recovery, setRecovery] = useState<{
    chunk: FailedNarration;
    phase: 'failed' | 'retrying';
  } | null>(null);
  const playAttempt = useRef(0);
  const pausedRef = useRef(false);
  /** Tracks which TTS provider is currently speaking (for pause/resume delegation) */
  const currentProviderRef = useRef<TTSProviderId | null>(null);
  const segmentDoneCounterRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  /**
   * Identifies the line that currently owns the reused element. Element identity
   * can no longer tell lines apart (there is one element), so a stale `ended` /
   * `error` / rejected-play path from an earlier line must be recognised by its
   * token instead of by which element it came from.
   */
  const playbackTokenRef = useRef(0);
  const onAudioStateChangeRef = useRef(onAudioStateChange);
  onAudioStateChangeRef.current = onAudioStateChange;
  const processQueueRef = useRef<() => void>(() => {});
  const metadataObserver = useRef(requestMetadata);
  metadataObserver.current = requestMetadata;
  const playbackObserver = useRef(onPlaybackEvent);
  playbackObserver.current = onPlaybackEvent;
  const diagnosticObserver = useRef(onPlayDiagnostic);
  diagnosticObserver.current = onPlayDiagnostic;
  const activePlay = useRef<{
    item: QueueItem;
    attempt: PlayAttempt;
    cancelled?: PlaybackCancellation | 'pause';
  } | null>(null);
  const diagnose = useCallback((event: PlayDiagnostic) => {
    try {
      diagnosticObserver.current?.(event);
    } catch {
      // A diagnostic consumer must never change the outcome of play().
    }
  }, []);
  const startedMessage = useRef<string | null>(null);
  const observePlayback = useCallback(
    (
      item: Pick<QueueItem, 'messageId' | 'partId'>,
      state: DiscussionPlaybackEvent['state'],
      errorCode?: string,
      detail?: Pick<DiscussionPlaybackEvent, 'failureReason' | 'cancelSource' | 'attempt'>,
    ) => {
      try {
        playbackObserver.current?.({
          messageId: item.messageId,
          partId: item.partId,
          state,
          audible:
            !playbackSettingsRef.current.ttsMuted && playbackSettingsRef.current.ttsVolume > 0,
          ...(activePlay.current?.item === item ? { attempt: activePlay.current.attempt } : {}),
          ...detail,
          ...(errorCode ? { errorCode } : {}),
        });
      } catch {
        /* Observability must not interrupt speech. */
      }
    },
    [],
  );

  // A blocked ordinary line has already left the queue. Keep just its prepared
  // bytes and identity. Replaying it must never finish a second queue item.
  const blocked = useRef<{
    messageId: string;
    partId: string;
    src: string;
    sequence: number;
    playing?: PlayAttempt;
  } | null>(null);
  const [replayState, setReplayState] = useState<'waiting' | 'ready' | 'playing' | null>(null);
  const refreshReplay = useCallback(() => {
    const clip = blocked.current;
    if (!clip) return;
    const busy =
      pausedRef.current || isPlayingRef.current || queueRef.current.length || prefetchedRef.current;
    setReplayState(clip.playing ? 'playing' : busy ? 'waiting' : 'ready');
  }, []);
  const skipReplay = useCallback(() => {
    const clip = blocked.current;
    if (!clip) return;
    blocked.current = null;
    if (clip.playing) releaseDiscussionAudioLine(getDiscussionAudioElement());
    setReplayState(null);
  }, []);
  const replay = useCallback(() => {
    const clip = blocked.current;
    const settings = playbackSettingsRef.current;
    if (
      !clip ||
      clip.playing ||
      pausedRef.current ||
      isPlayingRef.current ||
      queueRef.current.length ||
      prefetchedRef.current ||
      settings.ttsMuted ||
      !settings.ttsVolume
    )
      return;
    const audio = getDiscussionAudioElement();
    const attempt: PlayAttempt = { sequence: ++clip.sequence, trigger: 'retry_click' };
    const current = () => blocked.current === clip && clip.playing === attempt;
    clip.playing = attempt;
    refreshReplay();
    const { messageId, partId } = clip;
    diagnose({ messageId, partId, attempt, kind: 'attempt' });
    audio.src = clip.src;
    audio.defaultPlaybackRate = audio.playbackRate = settings.playbackSpeed;
    audio.volume = settings.ttsVolume;
    let started = false;
    audio.onplaying = () => {
      if (!current() || started || audio.paused) return;
      started = true;
      observePlayback(clip, 'started', undefined, { attempt });
    };
    audio.onended = () => {
      if (!current()) return;
      observePlayback(clip, 'ended', undefined, { attempt });
      skipReplay();
    };
    audio.onerror = () => {
      if (!current()) return;
      observePlayback(clip, 'failed', 'media', { attempt, failureReason: 'element_error' });
      skipReplay();
    };
    // Keep play() on the trusted click stack. A rejected click is never retried automatically.
    void audio.play().catch((error: unknown) => {
      if (!current()) return;
      const reason = playFailure(error);
      observePlayback(clip, 'failed', reason === 'not_supported' ? 'media' : 'play', {
        attempt,
        failureReason: reason,
      });
      if (reason === 'not_supported' || started) return skipReplay();
      releaseDiscussionAudioLine(audio);
      clip.playing = undefined;
      refreshReplay();
    });
  }, [diagnose, observePlayback, refreshReplay, skipReplay]);

  // A pause can reject an outstanding play(). Its rejection must not retire a clip
  // the learner kept, including when they have already pressed Resume on that clip.
  const playCurrentAudio = useCallback(
    (trigger: PlayAttempt['trigger'] = 'auto') => {
      const audio = audioRef.current;
      const finish = finishAudioRef.current;
      const item = currentItemRef.current;
      if (!audio || !finish || !item) return;
      const attempt = ++playAttempt.current;
      const previous = activePlay.current;
      const play: NonNullable<typeof activePlay.current> = {
        item,
        attempt: { sequence: previous?.item === item ? previous.attempt.sequence + 1 : 1, trigger },
      };
      activePlay.current = play;
      const identity = { messageId: item.messageId, partId: item.partId, attempt: play.attempt };
      diagnose({ ...identity, kind: 'attempt' });
      void audio.play().then(
        () => {
          if (finish === finishAudioRef.current && attempt === playAttempt.current)
            prefetchNextRef.current();
        },
        (error: unknown) => {
          const reason = playFailure(error);
          if (
            pausedRef.current ||
            attempt !== playAttempt.current ||
            finish !== finishAudioRef.current
          ) {
            // An element error can finish this line before play() rejects, even with no successor.
            diagnose({ ...identity, kind: 'stale', reason, cause: play.cancelled ?? 'unknown' });
            return;
          }
          finish(reason === 'not_supported' ? 'media' : 'play', reason);
        },
      );
    },
    [diagnose],
  );

  const holdFailedChunk = useCallback((item: QueueItem, prepared = false) => {
    if (!item.chunk || playbackSettingsRef.current.ttsMuted) return false;
    failedRef.current = { item, prepared };
    setRecovery({
      phase: 'failed',
      chunk: {
        messageId: item.messageId,
        partId: item.partId,
        agentId: item.agentId,
        ...item.chunk,
      },
    });
    return true;
  }, []);

  const finishChunk = useCallback(
    (item: QueueItem, failed = false) => {
      const segmentComplete = !item.chunk || item.chunk.chunkIndex + 1 === item.chunk.chunkCount;
      if (failed) observePlayback(item, 'failed');
      else if (segmentComplete) observePlayback(item, 'ended');
      startedMessage.current = null;
      currentItemRef.current = null;
      currentProviderRef.current = null;
      isPlayingRef.current = false;
      onAudioStateChangeRef.current?.(
        item.providerId === 'browser-native-tts' ? null : item.agentId,
        'idle',
      );
      if (failed && holdFailedChunk(item)) return;
      setRecovery(null);
      if (segmentComplete) segmentDoneCounterRef.current++;
      refreshReplay();
      if (!pausedRef.current) queueMicrotask(() => processQueueRef.current());
    },
    [holdFailedChunk, observePlayback, refreshReplay],
  );

  const finishBrowserLine = useCallback(
    (failed = false) => {
      const item = currentItemRef.current;
      if (item?.providerId === 'browser-native-tts') finishChunk(item, failed);
    },
    [finishChunk],
  );

  // A manual retry can spend time synthesizing or waiting for playback permission.
  // Only actual playback clears that indication; prefetch does not change it.
  const reportPlaying = useCallback(
    (item: QueueItem) => {
      if (failedRef.current || pausedRef.current) return;
      startedMessage.current = item.messageId;
      observePlayback(item, 'started');
      setRecovery(null);
      onAudioStateChangeRef.current?.(item.agentId, 'playing');
    },
    [observePlayback],
  );

  const {
    speak: browserSpeak,
    pause: browserPause,
    resume: browserResume,
    cancel: browserCancel,
  } = useBrowserTTS({
    // Same speed, volume and mute as server audio in the discussion and as
    // browser speech in the lecture; read per sentence, so a change applies
    // from the next sentence.
    getSettings: () => {
      const settings = playbackSettingsRef.current;
      return {
        locale: settings.locale,
        rate: settings.ttsSpeed * settings.playbackSpeed,
        volume: settings.ttsVolume,
        muted: settings.ttsMuted,
      };
    },
    onStart: () => {
      const item = currentItemRef.current;
      if (item?.providerId === 'browser-native-tts') reportPlaying(item);
    },
    onError: (code) => {
      startedMessage.current = null;
      const item = currentItemRef.current;
      if (item) observePlayback(item, 'failed', code);
      if (item?.providerId !== 'browser-native-tts') return;
      if (item.chunk) {
        browserCancelRef.current();
        finishBrowserLine(true);
      } else if (!pausedRef.current) onAudioStateChangeRef.current?.(item.agentId, 'generating');
    },
    onEnd: finishBrowserLine,
  });
  const browserCancelRef = useRef(browserCancel);
  browserCancelRef.current = browserCancel;
  const browserSpeakRef = useRef(browserSpeak);
  browserSpeakRef.current = browserSpeak;
  const browserPauseRef = useRef(browserPause);
  browserPauseRef.current = browserPause;
  const browserResumeRef = useRef(browserResume);
  browserResumeRef.current = browserResume;

  // Build agent index map for deterministic voice resolution
  const agentIndexMap = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const map = new Map<string, number>();
    agents.forEach((agent, i) => map.set(agent.id, i));
    agentIndexMap.current = map;
  }, [agents]);

  // Browser-native voices (dynamic, client-only) — same source the AgentBar
  // picker uses, so discussion resolution and the picker stay in sync.
  const browserVoices = useBrowserVoices();

  const resolveVoiceForAgent = useCallback(
    (agentId: string | null): ResolvedVoice | null => {
      // ONE selectable-provider list shared with the AgentBar picker: enabled
      // server/custom providers + opt-in browser-native. Students resolve against
      // it (fixes the #665 student-silence bug); the teacher uses the global
      // lecture voice (below).
      const providers = getSelectableProvidersWithVoices(
        ttsProvidersConfig,
        voiceProfiles,
        browserVoices,
      );
      const firstVoice = (): ResolvedVoice | null =>
        providers.length > 0
          ? {
              providerId: providers[0].providerId,
              voiceId: providers[0].voices[0]?.id ?? 'default',
            }
          : null;

      const agent = agentId ? agents.find((a) => a.id === agentId) : undefined;
      if (!agent) return firstVoice();

      // Teacher's voice = the global lecture selection, honored VERBATIM (incl.
      // its model) whenever that provider is enabled — identical to what the
      // lecture narration sends (lib/audio/narration-tts), so lecture and
      // discussion teacher never diverge. No voiceId re-validation/fallback that
      // could swap the user's chosen voice. Only if the global provider is itself
      // disabled does the teacher fall back to an enabled provider.
      if (agent.role === 'teacher') {
        const resolved = resolveNarratorVoiceBinding(
          agent.voiceConfig,
          {
            providerId: globalTtsProviderId,
            voiceId: globalTtsVoice,
            modelId: ttsProvidersConfig[globalTtsProviderId]?.modelId,
          },
          ttsProvidersConfig,
        );
        return isTTSProviderEnabled(resolved.providerId, ttsProvidersConfig[resolved.providerId])
          ? resolved
          : firstVoice();
      }

      const index = agentIndexMap.current.get(agentId!) ?? 0;
      return resolveAgentVoice(agent, index, providers, agentVoiceOverrides, unverifiedProviderId);
    },
    [
      agents,
      ttsProvidersConfig,
      voiceProfiles,
      browserVoices,
      globalTtsProviderId,
      globalTtsVoice,
      agentVoiceOverrides,
      unverifiedProviderId,
    ],
  );

  // Keep the assigned voice in the queue. Resolve an account's known refusals when
  // synthesis starts, including lookahead: another line may just have learned one.
  const playableItem = useCallback(
    (item: QueueItem): QueueItem | null => {
      const isUnavailable = (voice: ResolvedVoice) =>
        isVoiceBindingUnavailable(voice, playbackSettingsRef.current.accountScope);
      if (!item.agentId || !isUnavailable(item)) return item;
      const fallback = narratorVoiceAfterMissingClone({
        bound: item,
        failed: item,
        globalVoice: {
          providerId: globalTtsProviderId,
          voiceId: globalTtsVoice,
          modelId: ttsProvidersConfig[globalTtsProviderId]?.modelId,
        },
        providerConfigs: ttsProvidersConfig,
        usedFallbackVoice: false,
        isUnavailable,
      });
      return fallback
        ? {
            ...item,
            providerId: fallback.providerId,
            voiceId: fallback.voiceId,
            modelId: fallback.modelId,
            fallbackFor: voiceBindingKey(item, playbackSettingsRef.current.accountScope),
          }
        : null;
    },
    [globalTtsProviderId, globalTtsVoice, ttsProvidersConfig],
  );

  const generateAudio = useCallback(
    async (item: QueueItem, controller: AbortController): Promise<string> => {
      const providerConfig = ttsProvidersConfig[item.providerId];
      const agent = item.agentId ? agents.find((a) => a.id === item.agentId) : undefined;
      const providerOptions = await resolveAgentVoiceOptions(agent, {
        providerId: item.providerId,
        providerConfig: { ...providerConfig, modelId: item.modelId || providerConfig?.modelId },
        voiceId: item.voiceId,
        language: locale,
      });
      controller.signal.throwIfAborted();
      // A queued line can resume under a different account.
      const requestScope = playbackSettingsRef.current.accountScope;
      const res = await fetch('/api/generate/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The tts slot names the provider and model on the server.
        body: JSON.stringify({
          ...(item.requestMetadata && { metadata: item.requestMetadata }),
          text: item.text,
          audioId:
            item.chunk && item.chunk.chunkCount > 1
              ? `${item.partId}:chunk-${item.chunk.chunkIndex + 1}`
              : item.partId,
          ...(item.chunk && { resumableNarration: true }),
          ttsVoice: item.voiceId,
          ttsSpeed: ttsSpeed,
          ttsProviderOptions: providerOptions,
        }),
        signal: controller.signal,
      });

      const data = await res.json();
      if (!res.ok) {
        throw Object.assign(
          new Error(typeof data.error === 'string' ? data.error : `TTS API error: ${res.status}`),
          { errorCode: data.errorCode, accountScope: requestScope },
        );
      }
      if (!data.base64) throw new Error('No audio in response');

      controller.signal.throwIfAborted();
      return `data:audio/${data.format || 'mp3'};base64,${data.base64}`;
    },
    [agents, locale, ttsProvidersConfig, ttsSpeed],
  );

  const prefetchNext = useCallback(() => {
    // One active synthesis at a time, with at most one prepared segment ahead
    // of playback. Browser speech stays on the sequential playback path.
    if (!enabled || ttsMuted || pausedRef.current || failedRef.current || !isPlayingRef.current)
      return;
    if (abortControllerRef.current || prefetchedRef.current) return;
    const queued = queueRef.current[0];
    const item = queued && playableItem(queued);
    if (!item || item.providerId === 'browser-native-tts') return;
    const controller = new AbortController();
    prefetchedRef.current = {
      queued,
      item,
      controller,
      result: generateAudio(item, controller).then(
        (audioUrl) => ({ audioUrl }),
        (error: unknown) => ({ error }),
      ),
    };
  }, [enabled, ttsMuted, generateAudio, playableItem]);
  prefetchNextRef.current = prefetchNext;

  const processQueue = useCallback(async () => {
    if (pausedRef.current || failedRef.current) return;
    if (isPlayingRef.current || queueRef.current.length === 0) return;
    if (!enabled || ttsMuted) {
      queueRef.current = [];
      return;
    }

    if (blocked.current?.playing) skipReplay();
    const queued = queueRef.current.shift()!;
    const prefetched = prefetchedRef.current?.queued === queued ? prefetchedRef.current : null;
    if (prefetched) prefetchedRef.current = null;
    const item = prefetched?.item ?? playableItem(queued);
    if (!item) {
      finishChunk(queued, true);
      return;
    }
    if (item.fallbackFor && markVoiceBindingNoticeShown(item.fallbackFor)) {
      toast.warning(t('settings.qwenCloneDiscussionUnavailable'));
    }
    isPlayingRef.current = true;
    refreshReplay();
    currentItemRef.current = item;

    // Browser TTS
    if (item.providerId === 'browser-native-tts') {
      currentProviderRef.current = item.providerId;
      onAudioStateChangeRef.current?.(item.agentId, 'generating');
      void browserSpeakRef.current(item.text, item.voiceId).then((started) => {
        // Nothing will be spoken (e.g. no speech support): the line is over.
        if (!started && currentItemRef.current === item) finishBrowserLine(true);
      });
      prefetchNextRef.current();
      return;
    }

    // Server TTS — use the item's provider, not the global one
    currentProviderRef.current = item.providerId;
    onAudioStateChangeRef.current?.(item.agentId, 'generating');
    const controller = prefetched?.controller ?? new AbortController();
    abortControllerRef.current = controller;

    try {
      const result = prefetched
        ? await prefetched.result
        : await generateAudio(item, controller).then(
            (audioUrl) => ({ audioUrl }),
            (error: unknown) => ({ error }),
          );
      if (controller.signal.aborted || currentItemRef.current !== item) return;
      if ('error' in result) throw result.error;
      abortControllerRef.current = null;
      const audioUrl = result.audioUrl;
      // Reuse this playback module's element rather than creating one per line:
      // a fresh element's programmatic play() is what mobile autoplay policies
      // refuse, which left the discussion silent from the second line on.
      const audio = getDiscussionAudioElement();
      const token = ++playbackTokenRef.current;
      audio.src = audioUrl;
      const settings = playbackSettingsRef.current;
      audio.defaultPlaybackRate = settings.playbackSpeed;
      audio.playbackRate = settings.playbackSpeed;
      audio.volume = settings.ttsMuted ? 0 : settings.ttsVolume;
      audioRef.current = audio;
      let began = false;
      const finish = (
        failure?: 'play' | 'media',
        reason?: DiscussionPlaybackEvent['failureReason'],
      ) => {
        if (token !== playbackTokenRef.current || currentItemRef.current !== item) return;
        // A refused play can use this exact clip during the next user gesture.
        if (failure) observePlayback(item, 'failed', failure, { failureReason: reason });
        if (failure === 'play' && holdFailedChunk(queued, true)) {
          onAudioStateChangeRef.current?.(item.agentId, 'idle');
          return;
        }
        const attempt = activePlay.current?.attempt;
        const latest = playbackSettingsRef.current;
        if (
          !item.chunk &&
          !began &&
          reason === 'not_allowed' &&
          attempt?.trigger === 'auto' &&
          !latest.ttsMuted &&
          latest.ttsVolume > 0
        ) {
          blocked.current = {
            messageId: item.messageId,
            partId: item.partId,
            src: audioUrl,
            sequence: attempt.sequence,
          };
        }
        activePlay.current = null;
        audioRef.current = null;
        finishAudioRef.current = null;
        releaseDiscussionAudioLine(audio);
        finishChunk(queued, !!failure);
      };
      finishAudioRef.current = finish;
      // Assignment rather than addEventListener: the element is reused, so a
      // listener would otherwise accumulate once per line and fire this callback
      // several times for one line.
      audio.onended = () => finish();
      audio.onerror = () => finish('media', 'element_error');
      audio.onplaying = () => {
        if (currentItemRef.current === item && !audio.paused) {
          began = true;
          reportPlaying(item);
        }
      };
      audio.onwaiting = () => {
        if (currentItemRef.current === item && !pausedRef.current && !audio.paused)
          onAudioStateChangeRef.current?.(item.agentId, 'generating');
      };
      audio.onpause = () => {
        if (currentItemRef.current === item && audio.paused)
          onAudioStateChangeRef.current?.(item.agentId, 'idle');
      };
      if (!pausedRef.current) playCurrentAudio();
    } catch (err) {
      if (controller.signal.aborted || currentItemRef.current !== item) return;
      if (finishAudioRef.current) {
        finishAudioRef.current('media', playFailure(err));
        return;
      }
      abortControllerRef.current = null;
      observePlayback(item, 'failed', (err as { name?: string })?.name ?? 'synthesis');
      const failure = err as { errorCode?: unknown; accountScope?: string } | undefined;
      if (
        failure?.errorCode === 'QWEN_VC_RECLONE_REQUIRED' &&
        markVoiceBindingNoticeShown(voiceBindingKey(item))
      ) {
        toast.warning(t('settings.qwenCloneMigrationHint'));
      }
      let retry = false;
      if (item.agentId && isVoiceUnavailableCode(failure?.errorCode)) {
        markVoiceBindingUnavailable(item, failure?.accountScope);
        // Resolve the same line against the account that actually retries it.
        if (
          !item.fallbackFor ||
          failure?.accountScope !== playbackSettingsRef.current.accountScope
        ) {
          retry = true;
          queueRef.current.unshift(queued);
        }
      }
      if ((err as Error).name !== 'AbortError') {
        console.error('[DiscussionTTS] TTS generation failed:', err);
      }
      if (retry) {
        currentItemRef.current = null;
        currentProviderRef.current = null;
        isPlayingRef.current = false;
        onAudioStateChangeRef.current?.(item.agentId, 'idle');
        if (!pausedRef.current) queueMicrotask(() => processQueueRef.current());
      } else finishChunk(queued, true);
    }
  }, [
    enabled,
    t,
    ttsMuted,
    generateAudio,
    finishBrowserLine,
    finishChunk,
    holdFailedChunk,
    playCurrentAudio,
    reportPlaying,
    observePlayback,
    playableItem,
    refreshReplay,
    skipReplay,
  ]);

  processQueueRef.current = processQueue;

  const handleSegmentSealed = useCallback(
    (messageId: string, partId: string, fullText: string, agentId: string | null) => {
      if (!fullText.trim()) return;
      const identity = { messageId, partId };
      if (!enabled || ttsMuted) {
        observePlayback(identity, ttsMuted ? 'muted' : 'disabled');
        return;
      }

      // No enabled provider for this agent ⇒ skip TTS (no silent browser-native).
      const resolved = resolveVoiceForAgent(agentId);
      if (!resolved) {
        observePlayback(identity, 'disabled');
        return;
      }
      observePlayback(identity, 'queued');
      const { providerId, modelId, voiceId } = resolved;
      const effectiveModelId = resolveTTSModelForVoice(
        providerId,
        voiceId,
        modelId ?? ttsProvidersConfig[providerId]?.modelId,
        ttsProvidersConfig[providerId]?.voices,
      );
      let metadata: Readonly<Record<string, string>> | undefined;
      try {
        const reported = metadataObserver.current?.({ messageId, partId, agentId });
        if (reported)
          metadata = Object.fromEntries(
            Object.entries(reported).filter(([, value]) => typeof value === 'string'),
          );
      } catch {
        /* Host observation never changes playback. */
      }
      const chunks = resumableNarration ? splitNarrationText(fullText) : [fullText];
      for (const [chunkIndex, text] of chunks.entries()) {
        queueRef.current.push({
          requestMetadata: metadata,
          messageId,
          partId,
          text,
          agentId,
          providerId,
          modelId: effectiveModelId,
          voiceId,
          ...(resumableNarration && { chunk: { chunkIndex, chunkCount: chunks.length } }),
        });
      }

      if (!isPlayingRef.current) {
        processQueueRef.current();
      } else {
        prefetchNextRef.current();
      }
    },
    [
      enabled,
      ttsMuted,
      resolveVoiceForAgent,
      ttsProvidersConfig,
      resumableNarration,
      observePlayback,
    ],
  );

  const retryNarration = useCallback(() => {
    const failed = failedRef.current;
    if (!failed || playbackSettingsRef.current.ttsMuted) return;
    failedRef.current = null;
    setRecovery((current) => current && { ...current, phase: 'retrying' });
    if (failed.prepared) {
      if (!pausedRef.current) playCurrentAudio('retry_click');
    } else {
      queueRef.current.unshift(failed.item);
      processQueueRef.current();
    }
  }, [playCurrentAudio]);

  const cleanup = useCallback(
    (cancelSource: PlaybackCancellation = 'unknown', keepBlocked = false) => {
      if (!keepBlocked) skipReplay();
      if (activePlay.current) activePlay.current.cancelled ??= cancelSource;
      if (currentItemRef.current)
        observePlayback(currentItemRef.current, 'cancelled', undefined, { cancelSource });
      activePlay.current = null;
      for (const item of queueRef.current)
        observePlayback(item, 'cancelled', undefined, { cancelSource });
      startedMessage.current = null;
      failedRef.current = null;
      setRecovery(null);
      pausedRef.current = false;
      currentProviderRef.current = null;
      currentItemRef.current = null;
      finishAudioRef.current = null;
      prefetchedRef.current?.controller.abort();
      prefetchedRef.current = null;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      // The element outlives this line now, so the line's handlers have to go with
      // it: a leftover handler would let a late event finish the *next* line.
      playbackTokenRef.current++;
      if (audioRef.current) {
        const audio = audioRef.current;
        audioRef.current = null;
        releaseDiscussionAudioLine(audio);
      }
      browserCancelRef.current();
      queueRef.current = [];
      isPlayingRef.current = false;
      segmentDoneCounterRef.current = 0;
      refreshReplay();
      onAudioStateChangeRef.current?.(null, 'idle');
    },
    [observePlayback, refreshReplay, skipReplay],
  );

  /** Pause TTS audio (browser-native or server). Does NOT stop the SSE stream. */
  const pause = useCallback(() => {
    if (pausedRef.current) return;
    pausedRef.current = true;
    if (blocked.current?.playing) skipReplay();
    refreshReplay();
    if (activePlay.current) activePlay.current.cancelled = 'pause';
    if (currentItemRef.current) observePlayback(currentItemRef.current, 'paused');
    if (currentItemRef.current)
      onAudioStateChangeRef.current?.(currentItemRef.current.agentId, 'idle');
    if (currentProviderRef.current === 'browser-native-tts') {
      browserPauseRef.current();
    } else if (audioRef.current && !audioRef.current.paused) {
      audioRef.current.pause();
    }
  }, [observePlayback, refreshReplay, skipReplay]);

  /** Resume TTS audio. If the previous utterance already ended while paused, advance the queue. */
  const resume = useCallback(() => {
    if (!pausedRef.current) return;
    pausedRef.current = false;
    refreshReplay();
    if (currentItemRef.current) observePlayback(currentItemRef.current, 'resumed');
    if (failedRef.current) return;
    if (currentProviderRef.current === 'browser-native-tts') {
      browserResumeRef.current();
    } else if (audioRef.current && audioRef.current.paused) {
      playCurrentAudio('resume');
    } else if (!isPlayingRef.current) {
      // Audio finished while paused — kick-start the queue
      processQueueRef.current();
    }
    prefetchNextRef.current();
  }, [playCurrentAudio, observePlayback, refreshReplay]);

  useEffect(() => {
    if (ttsMuted || !ttsVolume || !enabled) skipReplay();
    else if (blocked.current?.playing) {
      const audio = getDiscussionAudioElement();
      audio.volume = ttsVolume;
      audio.playbackRate = playbackSpeed;
    }
  }, [enabled, ttsMuted, ttsVolume, playbackSpeed, skipReplay]);

  useEffect(() => () => skipReplay(), [accountScope, skipReplay]);

  // Sync playbackSpeed to currently playing audio in real-time
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.defaultPlaybackRate = playbackSpeed;
      audioRef.current.playbackRate = playbackSpeed;
    }
  }, [playbackSpeed]);

  // Sync volume and mute to currently playing audio in real-time
  useEffect(() => {
    const item = currentItemRef.current;
    if (item) {
      if (ttsMuted || ttsVolume === 0) observePlayback(item, 'muted');
      else if (startedMessage.current === item.messageId && !pausedRef.current)
        observePlayback(item, 'started');
    }
    if (audioRef.current) {
      audioRef.current.volume = ttsMuted ? 0 : ttsVolume;
    }
  }, [ttsVolume, ttsMuted, observePlayback]);

  // Muting keeps the current clip's position (the volume effect silences it).
  // PlaybackChromeRoot also sets enabled=false while muted, so distinguish
  // that from turning TTS off. Only speculative work is cancelled on mute.
  useEffect(() => {
    if (ttsMuted && failedRef.current) {
      cleanup('muted');
    } else if (ttsMuted) {
      prefetchedRef.current?.controller.abort();
      prefetchedRef.current = null;
    } else if (!enabled) {
      cleanup('disabled');
    } else {
      prefetchNextRef.current();
    }
  }, [enabled, ttsMuted, cleanup]);

  useEffect(() => () => cleanup('unmount'), [cleanup]);

  /**
   * Returns true when TTS audio for the *current* segment is still playing.
   * Uses a monotonic counter so the buffer releases as soon as one segment's
   * audio finishes, even if the next segment starts immediately.
   *
   * Given a segment's ids, it answers for that segment only: whether it is
   * still playing, synthesizing or queued. A short segment can finish before
   * its text is shown, and the counter alone would then hold that text until
   * the next segment had played as well.
   */
  const shouldHold = useCallback((messageId?: string, partId?: string) => {
    const isSegment = (item: QueueItem | null) =>
      !!item && item.messageId === messageId && item.partId === partId;
    return {
      holding:
        partId === undefined
          ? !!failedRef.current || isPlayingRef.current || queueRef.current.length > 0
          : isSegment(failedRef.current?.item ?? null) ||
            isSegment(currentItemRef.current) ||
            queueRef.current.some(isSegment),
      segmentDone: segmentDoneCounterRef.current,
    };
  }, []);

  return {
    handleSegmentSealed,
    cleanup,
    pause,
    resume,
    shouldHold,
    retryNarration,
    replayState,
    replay,
    skipReplay,
    failedNarration: recovery?.phase === 'failed' ? recovery.chunk : null,
    retryingNarration: !ttsMuted && recovery?.phase === 'retrying' ? recovery.chunk : null,
  };
}

import { createHash } from 'node:crypto';

import { DEFAULT_MAX_DELAY_MS } from '@openmaic/generation';
import {
  agentToolBudgetRemainingMs,
  DEFAULT_AGENT_TOOL_TIMEOUT_MS,
} from '@/lib/agent/runtime/tool-timeout';
import { mossWeTextUrl } from '@/lib/audio/moss-wetext';
import { configuredDefaultVoice } from '@/lib/audio/provider-default-voice';
import {
  isManagedMossTts,
  mossRoleGender,
  mossRoleVoice,
  narrationSpokenText,
  precedingSpeechTexts,
} from '@/lib/audio/moss-tts';
import {
  authorizeMediaModel,
  serverMediaConnection,
  type MediaConnection,
} from '@/lib/server/model-config/media';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { getVoiceRegistrationAdapter } from '@/lib/audio/voice-registration';
import { audioFailureKind } from '@/lib/audio/provider-error';
import { DEFAULT_TTS_MODELS, DEFAULT_TTS_VOICES, TTS_PROVIDERS } from '@/lib/audio/constants';
import { generateTTS, TTSRateLimitError, TTSRequestTimeoutError } from '@/lib/audio/tts-providers';
import { runFailureCode, type RunFailureErrorCode } from '@/lib/server/generation/run/failure-code';
import { SCENE_MAX_RETRIES, withRouteRetry } from '@/lib/server/generation/run/retry';
import { isUpstreamQuotaExhausted } from '@/lib/server/llm-error-response';
import { getMossTtsConcurrency } from '@/lib/server/narration-concurrency';
import { createSemaphore, lazyBoundedMap } from '@/lib/utils/concurrency';
import type { TTSProviderId, TTSSpeaker } from '@/lib/audio/types';
import { BROWSER_NATIVE_TTS_PROVIDER_ID } from '@/lib/audio/provider-enablement';
import type { LegacySpeechAction, SpeechAction } from '@/lib/types/action';
import type { GeneratedAgentConfig, Scene } from '@/lib/types/stage';
import { adapterOptions } from '@/lib/server/model-config/adapter-options';
import { resolveTTSModel, slotTTSModel } from '@/lib/server/provider-config';
import { persistClassroomMediaBytes } from '@/lib/server/classroom-media-bytes';

export interface SceneTtsFailure {
  id: string;
  /** `runFailureCode().errorCode`. Never a provider body or `error.message`. */
  reason: RunFailureErrorCode;
  /** Safe recovery instruction, independent of the provider’s public error code. */
  recovery?: 'reclone';
}

/**
 * The one voice every line of this synthesis used. Narration is voiced by the
 * roster teacher's binding when it belongs to the tts slot's provider, and by
 * the provider default otherwise; saying which is what lets the agent see that
 * a roster change did (or did not) reach the audio.
 */
export interface SceneTtsVoice {
  /** `providerId::voiceId`; the voice part is empty when the provider has no default. */
  binding: string;
  source: 'roster-teacher' | 'teacher-gender' | 'provider-default';
  /** The teacher whose binding applied, or who was passed over for the default. */
  teacher?: string;
  /** Why a teacher binding did not apply. */
  fallbackReason?:
    | 'no-teacher'
    | 'teacher-unbound'
    | 'teacher-bound-to-other-provider'
    | 'voice-unavailable';
}

export interface SceneTtsSummary {
  available: boolean;
  changed: boolean;
  generated: number;
  skipped: number;
  failed: SceneTtsFailure[];
  voice?: SceneTtsVoice;
}

/** Small default. `OPENMAIC_AGENT_TTS_CONCURRENCY` overrides it. The cap is per process. */
const AGENT_TTS_IN_FLIGHT_DEFAULT = 1;
const AGENT_TTS_CONCURRENCY_ENV = 'OPENMAIC_AGENT_TTS_CONCURRENCY';

interface ProviderGateEntry {
  gate: ReturnType<typeof createSemaphore>;
  /** Narration calls using this entry, including those waiting on Retry-After. */
  callers: number;
  /** Epoch ms. Provider calls on this connection wait until then. */
  notBefore: number;
}

const providerGates = new Map<string, ProviderGateEntry>();

function agentTtsInFlightLimit(): number {
  const raw = process.env[AGENT_TTS_CONCURRENCY_ENV]?.trim();
  if (!raw) return AGENT_TTS_IN_FLIGHT_DEFAULT;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 ? value : AGENT_TTS_IN_FLIGHT_DEFAULT;
}

function connectionGateKey(connection: {
  providerId: string;
  baseUrl?: string;
  apiKey?: string;
  managed: boolean;
  deploymentProviderId?: string;
}): string {
  if (connection.managed && connection.deploymentProviderId) {
    return `managed:${connection.deploymentProviderId}`;
  }
  const keyHash = createHash('sha256')
    .update(connection.apiKey ?? '', 'utf8')
    .digest('hex');
  return `account:${connection.providerId}\0${connection.baseUrl ?? ''}\0${keyHash}`;
}

type ConnectionGateIdentity = {
  providerId: string;
  baseUrl?: string;
  apiKey?: string;
  managed: boolean;
  deploymentProviderId?: string;
};

function sweepIdleProviderGates(now: number) {
  for (const [key, entry] of providerGates) {
    if (entry.callers === 0 && entry.notBefore <= now) providerGates.delete(key);
  }
}

function holdProviderGate(connection: ConnectionGateIdentity, limit: number) {
  sweepIdleProviderGates(Date.now());
  const key = connectionGateKey(connection);
  let entry = providerGates.get(key);
  if (!entry) {
    entry = { gate: createSemaphore(limit), callers: 0, notBefore: 0 };
    providerGates.set(key, entry);
  }
  entry.callers += 1;
  return { key, entry };
}

function releaseProviderGate(held: { key: string; entry: ProviderGateEntry }) {
  held.entry.callers -= 1;
  if (
    held.entry.callers === 0 &&
    held.entry.notBefore <= Date.now() &&
    providerGates.get(held.key) === held.entry
  ) {
    providerGates.delete(held.key);
  }
}

function noteConnectionRetryAfter(entry: ProviderGateEntry, retryAfterMs: number) {
  const clamped = Math.min(DEFAULT_MAX_DELAY_MS, retryAfterMs);
  if (!(clamped > 0)) return;
  entry.notBefore = Math.max(entry.notBefore, Date.now() + clamped);
}

function consumeConnectionCooldown(entry: ProviderGateEntry, coveredUntil: number) {
  // An injected sleep does not move Date.now(). Pull a covered deadline back to
  // now so the next acquire does not wait forever. A real sleep has already
  // passed it, so this assignment does not change notBefore.
  if (entry.notBefore <= coveredUntil) {
    entry.notBefore = Math.min(entry.notBefore, Date.now());
  }
}

function cooldownExceedsBudgetError(): Error {
  return Object.assign(new Error('TTS retry wait exceeds the remaining tool budget'), {
    statusCode: 429,
    ttsBudgetWait: true,
  });
}

function isTtsBudgetWaitError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { ttsBudgetWait?: unknown }).ttsBudgetWait === true
  );
}

/** Test-only. Drops connection gates and their Retry-After deadlines. */
export function resetAgentTtsProviderGatesForTests(): void {
  providerGates.clear();
}

/** Model-visible tally. Error codes only, never action ids or provider bodies. */
export function formatTtsFailureTally(
  failed: readonly Pick<SceneTtsFailure, 'reason' | 'recovery'>[],
): string {
  if (failed.length === 0) return '0 failed';
  const counts = new Map<string, number>();
  for (const failure of failed) {
    counts.set(failure.reason, (counts.get(failure.reason) ?? 0) + 1);
  }
  const breakdown = [...counts].map(([code, count]) => `${code}\u00d7${count}`).join(', ');
  const guidance = failed.some((failure) => failure.recovery === 'reclone')
    ? ' Re-upload the reference audio to clone the saved voice again.'
    : '';
  return `${failed.length} failed (${breakdown})${guidance}`;
}

export interface SceneTtsInput {
  scene: Scene;
  courseScenes?: readonly Scene[];
  /**
   * The course's subject hint for managed MOSS (`mossCourseSubject(stage)`:
   * the outline's subject label, else the course name).
   */
  subject?: string;
  force: boolean;
  roster?: readonly GeneratedAgentConfig[] | null;
  signal?: AbortSignal;
  /** The run's owner, whose tts slot applies. */
  ownerId?: string;
  /** Retry sleep. Production waits; tests pass a fake clock. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Budget when `signal` is not the tool-timeout signal. Defaults to the
   * `generate_tts` budget. A tool-timeout deadline on `signal` wins.
   */
  budgetMs?: number;
}

function remainingBudgetMs(input: SceneTtsInput, startedAt: number): number {
  const fromTool = agentToolBudgetRemainingMs(input.signal);
  if (fromTool !== undefined) return fromTool;
  return (input.budgetMs ?? DEFAULT_AGENT_TOOL_TIMEOUT_MS) - (Date.now() - startedAt);
}

async function waitForConnectionCooldown(
  entry: ProviderGateEntry,
  input: SceneTtsInput,
  startedAt: number,
): Promise<void> {
  for (;;) {
    const deadline = entry.notBefore;
    const wait = deadline - Date.now();
    if (wait <= 0) return;
    if (input.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (wait >= remainingBudgetMs(input, startedAt)) throw cooldownExceedsBudgetError();
    await (input.sleep ?? abortableSleep)(wait, input.signal);
    // Same fake-timer pullback as consumeConnectionCooldown.
    if (entry.notBefore <= deadline) {
      entry.notBefore = Math.min(entry.notBefore, Date.now());
      return;
    }
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function narratorVoice(roster: SceneTtsInput['roster']) {
  return roster?.find((agent) => agent.role === 'teacher' && agent.voiceConfig)?.voiceConfig;
}

/**
 * Who narrates, for a provider that designs a voice from a description: the
 * same teacher narratorVoice picks (the first bound one, else the first).
 */
function narratorSpeaker(roster: SceneTtsInput['roster']): TTSSpeaker | undefined {
  const teacher =
    roster?.find((agent) => agent.role === 'teacher' && agent.voiceConfig) ??
    roster?.find((agent) => agent.role === 'teacher');
  if (!teacher) return undefined;
  return {
    ...(teacher.name ? { name: teacher.name } : {}),
    ...(teacher.role ? { role: teacher.role } : {}),
    ...(teacher.persona ? { persona: teacher.persona } : {}),
    ...(teacher.voiceDesign ? { voiceDesign: teacher.voiceDesign } : {}),
  };
}

function voiceReport(
  roster: SceneTtsInput['roster'],
  providerId: string,
  voice: string,
  matchedGender = false,
): SceneTtsVoice {
  // The same teacher narratorVoice picks: the first bound one, else the first.
  const teacher =
    roster?.find((agent) => agent.role === 'teacher' && agent.voiceConfig) ??
    roster?.find((agent) => agent.role === 'teacher');
  const bound = teacher?.voiceConfig;
  const binding = `${providerId}::${voice}`;
  if (bound?.providerId === providerId && bound.voiceId === voice) {
    return { binding, source: 'roster-teacher', teacher: teacher!.name };
  }
  if (matchedGender && teacher) return { binding, source: 'teacher-gender', teacher: teacher.name };
  return {
    binding,
    source: 'provider-default',
    ...(teacher?.name ? { teacher: teacher.name } : {}),
    fallbackReason: !teacher
      ? 'no-teacher'
      : bound?.providerId === providerId && bound.voiceId
        ? 'voice-unavailable'
        : bound?.providerId && bound.voiceId
          ? 'teacher-bound-to-other-provider'
          : 'teacher-unbound',
  };
}

/** One line for a tool result: which voice the synthesized lines used, and why. */
export function describeNarrationVoice(voice: SceneTtsVoice): string {
  if (voice.source === 'teacher-gender') {
    return `Voice: ${voice.binding} (matched teacher "${voice.teacher}"'s voice profile).`;
  }
  if (voice.source === 'roster-teacher') {
    return `Voice: ${voice.binding} (teacher "${voice.teacher}"'s roster binding).`;
  }
  const why =
    voice.fallbackReason === 'no-teacher'
      ? 'the roster has no teacher'
      : voice.fallbackReason === 'voice-unavailable'
        ? `teacher "${voice.teacher}"'s saved voice is unavailable on this model`
        : voice.fallbackReason === 'teacher-bound-to-other-provider'
          ? `teacher "${voice.teacher}" is bound to a voice of another provider`
          : `teacher "${voice.teacher}" has no voice bound`;
  return `Voice: ${voice.binding} (provider default; ${why}).`;
}

function audioMime(format: string) {
  return format === 'wav' ? 'audio/wav' : format === 'ogg' ? 'audio/ogg' : 'audio/mpeg';
}

/** Check whether a TTS connection is enabled and usable. */
export function hasConfiguredTtsCapability(
  connection: MediaConnection | 'off' | null | undefined,
): boolean {
  if (
    !connection ||
    connection === 'off' ||
    !connection.providerId ||
    connection.providerId === BROWSER_NATIVE_TTS_PROVIDER_ID
  ) {
    return false;
  }
  const providerId = connection.providerId as TTSProviderId;
  const provider = TTS_PROVIDERS[providerId as keyof typeof TTS_PROVIDERS];
  if (provider?.requiresApiKey && !connection.apiKey) {
    return false;
  }
  return true;
}

/** Server-configured narration synthesis into the stage's classroom-media path. */
export async function synthesizeSceneNarration(input: SceneTtsInput): Promise<SceneTtsSummary> {
  const startedAt = Date.now();
  // The tts slot decides the provider; the narrator's bound voice applies
  // only when it belongs to that provider.
  const connection = await serverMediaConnection('tts', input.ownerId);
  if (!hasConfiguredTtsCapability(connection)) {
    return { available: false, changed: false, generated: 0, skipped: 0, failed: [] };
  }
  const activeConnection = connection as MediaConnection;
  const providerId = activeConnection.providerId as TTSProviderId;
  const bound = narratorVoice(input.roster);
  const apiKey = activeConnection.apiKey ?? '';
  const moss = isManagedMossTts(activeConnection);
  const speaker = narratorSpeaker(input.roster);
  const gender = moss ? mossRoleGender(speaker?.voiceDesign) : undefined;
  const voice = moss
    ? mossRoleVoice(
        activeConnection.voices,
        bound?.providerId === providerId ? bound.voiceId : undefined,
        gender,
        configuredDefaultVoice(activeConnection.options, activeConnection.voices),
      )
    : bound?.providerId === providerId && bound.voiceId
      ? bound.voiceId
      : configuredDefaultVoice(activeConnection.options, activeConnection.voices) ||
        DEFAULT_TTS_VOICES[providerId as keyof typeof DEFAULT_TTS_VOICES] ||
        '';
  const model =
    activeConnection.modelId ??
    (DEFAULT_TTS_MODELS[providerId as keyof typeof DEFAULT_TTS_MODELS] || '');
  let generated = 0;
  let skipped = 0;
  const failed: SceneTtsFailure[] = [];
  const agentLimit = agentTtsInFlightLimit();
  const limit = moss
    ? Math.min(
        getMossTtsConcurrency(),
        process.env[AGENT_TTS_CONCURRENCY_ENV]?.trim() ? agentLimit : Infinity,
      )
    : agentLimit;
  const held = holdProviderGate(activeConnection, limit);
  try {
    const actions = input.scene.actions ?? [];
    const synthesize = async (action: (typeof actions)[number]) => {
      if (action.type !== 'speech' || !(action as SpeechAction).text) return;
      const speech = action as SpeechAction;
      if (!input.force && speech.audioId) {
        skipped += 1;
        return;
      }
      if (input.signal?.aborted) throw new Error('aborted');
      // Same retry as a classroom narration clip: a retryable failure, including
      // 429, sleeps before the next attempt, and never longer than that clip's
      // backoff cap. The in-flight slot covers the provider call only; the retry
      // sleep and the connection cooldown wait do not hold it. A retryable rate
      // limit stores Retry-After on the connection, so the last attempt and a
      // parallel call still wait before the next acquire. A quota refusal does
      // not. A wait the remaining tool budget cannot cover fails this line
      // instead of sleeping. A timeout still aborts the tool instead of being
      // retried.
      let retryAfterMs = 0;
      let lastError: unknown;
      try {
        const audio = await withRouteRetry(
          async () => {
            if (input.signal?.aborted) throw new Error('aborted');
            for (;;) {
              await waitForConnectionCooldown(held.entry, input, startedAt);
              // Re-check inside the slot. A queued caller can be released after a
              // sibling records Retry-After; leave the slot and wait outside it.
              let deferred = false;
              const audio = await held.entry.gate.run(async () => {
                if (held.entry.notBefore > Date.now()) {
                  deferred = true;
                  return undefined;
                }
                try {
                  getVoiceRegistrationAdapter(providerId)?.assertVoiceCompatible?.(
                    voice,
                    activeConnection.voices,
                  );
                  // Resolve and authorize the wire model only after checking the saved voice.
                  const modelId =
                    (activeConnection.origin === 'configuration'
                      ? slotTTSModel(providerId, model, voice, activeConnection.voices)
                      : resolveTTSModel(providerId, model, voice, activeConnection.voices)) || '';
                  authorizeMediaModel(activeConnection, 'tts', modelId);
                  return await generateTTS(
                    {
                      providerId,
                      modelId,
                      apiKey,
                      ...(moss
                        ? {
                            previousTexts: precedingSpeechTexts(
                              input.courseScenes ?? [input.scene],
                              input.scene.id,
                              speech.id,
                            ),
                            ...(input.subject ? { subject: input.subject } : {}),
                          }
                        : {}),
                      baseUrl: activeConnection.baseUrl,
                      managed: activeConnection.managed,
                      publicOnly: activeConnection.userEndpoint,
                      voice,
                      ...(activeConnection.voices ? { voices: activeConnection.voices } : {}),
                      speed: speech.speed,
                      mossWeTextUrl: mossWeTextUrl(activeConnection),
                      // The provider's own options (a VoxCPM backend, say).
                      providerOptions: adapterOptions(activeConnection),
                      ...(speaker ? { speaker } : {}),
                      signal: input.signal,
                    },
                    narrationSpokenText(speech),
                  );
                } catch (error) {
                  lastError = error;
                  // Quota exhaustion is not a retryable rate limit. Do not keep its Retry-After.
                  // MiniMax attaches ProviderQuotaExhaustedError; OpenAI-compatible
                  // providers attach the JSON body as cause.data (insufficient_quota).
                  if (
                    error instanceof TTSRateLimitError &&
                    error.retryAfterMs !== undefined &&
                    !isUpstreamQuotaExhausted(error)
                  ) {
                    retryAfterMs = Math.max(retryAfterMs, error.retryAfterMs);
                    noteConnectionRetryAfter(held.entry, error.retryAfterMs);
                  }
                  throw error;
                }
              });
              if (!deferred) {
                if (audio === undefined) throw new Error('TTS provider returned no audio');
                return audio;
              }
            }
          },
          {
            label: `agent-tts ${action.id}`,
            maxRetries: SCENE_MAX_RETRIES,
            refusalStatus: 400,
            signal: input.signal,
            sleep: async (ms, signal) => {
              if (signal?.aborted || input.signal?.aborted) {
                throw new DOMException('Aborted', 'AbortError');
              }
              const pace = retryAfterMs;
              retryAfterMs = 0;
              const wait = Math.min(DEFAULT_MAX_DELAY_MS, Math.max(ms, pace));
              if (wait > 0 && wait >= remainingBudgetMs(input, startedAt)) {
                throw lastError ?? cooldownExceedsBudgetError();
              }
              const coveredUntil = Date.now() + wait;
              await (input.sleep ?? abortableSleep)(wait, signal);
              consumeConnectionCooldown(held.entry, coveredUntil);
            },
            rethrow: (error) =>
              error instanceof TTSRequestTimeoutError ||
              audioFailureKind(error) === 'voice-incompatible' ||
              audioFailureKind(error) === 'timeout' ||
              input.signal?.aborted === true ||
              isTtsBudgetWaitError(error),
          },
        );
        if (input.signal?.aborted) throw new Error('aborted');
        // The persisted reference is the RELATIVE classroom-media path (the
        // agent runtime has no request origin; relative stays valid on any
        // deployment origin — see classroom-media-bytes.ts). The browser's
        // narration consumers (timeline status/preview, playback, exports)
        // resolve a speech line through the legacy (audioId, audioUrl) pair:
        // `audioId` alone is never resolvable to bytes client-side, while a
        // present `audioUrl` marks the line voiced and is what the audio
        // element / fetch fallback plays. Stamp the same relative path on both.
        const audioId = await persistClassroomMediaBytes({
          stageId: input.scene.stageId,
          bytes: Buffer.from(audio.audio),
          mime: audioMime(audio.format),
          prefix: `tts-${action.id}`,
          signal: input.signal,
        });
        speech.audioId = audioId;
        (speech as LegacySpeechAction).audioUrl = audioId;
        generated += 1;
      } catch (error) {
        if (input.signal?.aborted) throw error;
        // A hung provider must fail the tool call with the retryable timeout
        // error instead of degrading into a per-action failure: the remaining
        // actions would hit the same hung upstream and the session would wedge.
        if (
          error instanceof TTSRequestTimeoutError ||
          error instanceof ModelAuthorizationError ||
          audioFailureKind(error) === 'timeout'
        )
          throw error;
        failed.push({
          id: action.id,
          reason: runFailureCode(error).errorCode,
          ...(audioFailureKind(error) === 'voice-incompatible'
            ? { recovery: 'reclone' as const }
            : {}),
        });
      }
    };
    if (moss) {
      let failedFatally = false;
      const settled = await Promise.allSettled(
        lazyBoundedMap(
          actions,
          limit,
          async (action) => {
            try {
              await synthesize(action);
            } catch (error) {
              failedFatally = true;
              throw error;
            }
          },
          { shouldContinue: () => !failedFatally },
        ),
      );
      const rejected = settled.find((result) => result.status === 'rejected');
      if (rejected) throw rejected.reason;
      const order = new Map(actions.map((action, index) => [action.id, index]));
      failed.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    } else {
      for (const action of actions) await synthesize(action);
    }
    return {
      available: true,
      changed: generated > 0,
      generated,
      skipped,
      failed,
      voice: voiceReport(
        input.roster,
        providerId,
        voice,
        !!gender &&
          !!activeConnection.voices?.some((entry) => entry.id === voice && entry.gender === gender),
      ),
    };
  } finally {
    releaseProviderGate(held);
  }
}

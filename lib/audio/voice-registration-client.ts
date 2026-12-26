'use client';

/**
 * Provider-neutral client orchestrator for the auto-voice register-once flow.
 *
 * Given a provider id + voice design, it resolves a deterministic voice id,
 * ensures the voice is registered on the backend via the Runtime (which
 * dispatches to the provider's adapter), and caches the reference clip
 * in IndexedDB so a GC'd voice can be re-registered. Callers decide *whether*
 * their provider supports registration; this module is provider-agnostic.
 */

import { db } from '@/lib/device-storage/database';
import { blobToBase64, speechRuntime } from '@/lib/speech-client';
import { getDeterministicVoiceId, type VoiceDesign } from '@/lib/audio/voice-design';
import { VoiceVerificationRequiredError } from '@/lib/audio/provider-error';
import { clearVoiceBindingUnavailable } from '@/lib/audio/unavailable-voice-bindings';
import { effectiveTarget } from '@/lib/model-settings/capabilities';
import { modelSettingsClient } from '@/lib/model-settings/client';
import { RuntimeApiError, type RegisteredVoice } from '@/runtime/contract/generated/sdk';

/**
 * The model a voice is registered for. It derives the deterministic voice id
 * and keys the session memo; it is not sent: the server registers with the
 * provider and model the `tts` slot resolves to.
 */
export interface VoiceRegistrationRequestConfig {
  ttsModelId?: string;
}

export interface UserVoiceRegistrationParams {
  name: string;
  /** The browser account whose cached availability a successful registration clears. */
  accountScope?: string;
  referenceAudio: Blob;
  expectedServiceId?: string;
  expectedRevision?: number;
  /** Optional metadata; current enrollment APIs do not require a transcript. */
  refText?: string;
}

function base64ToBlob(base64: string, mimeType?: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType || 'audio/wav' });
}

/**
 * Register a user-provided sample with the `tts` slot's provider (`providerId`
 * is the provider the voice is recorded for locally) and return the provider's
 * authoritative voice id.
 */
export async function registerVoiceFromReference(
  providerId: string,
  params: UserVoiceRegistrationParams,
): Promise<string> {
  const referenceAudio = await blobToBase64(params.referenceAudio);
  const answer = await speechRuntime.registerVoice({
    body: {
      provider: providerId,
      service: params.expectedServiceId,
      expectedSeq: params.expectedRevision,
      voiceId: params.name.trim(),
      referenceAudio,
      mimeType: params.referenceAudio.type || 'audio/wav',
      referenceText: params.refText,
    },
  });
  const voiceId = answer.voiceId?.trim();
  if (!voiceId) throw new Error('Voice registration returned no voice id');
  if (answer.registered === false) {
    if (answer.requiresVerification) throw new VoiceVerificationRequiredError(voiceId);
    throw new Error('Voice registration did not complete');
  }
  clearVoiceBindingUnavailable({ providerId, voiceId: params.name.trim() }, params.accountScope);
  clearVoiceBindingUnavailable({ providerId, voiceId }, params.accountScope);
  return voiceId;
}

// Confirmed-registered + in-flight memos, keyed by (voiceId, model) within the
// provider the workspace's `tts` slot resolves to. The same voice id may be
// unregistered on another backend serving the same model, so the memo is
// scoped to that provider (its id, registry entry and endpoint) and to the
// settings revision: switching the slot, or editing its provider, registers
// again (the server's existence check makes that cheap).
const registeredThisSession = new Set<string>();
const inFlight = new Map<string, Promise<string | undefined>>();

/** The TTS provider registrations are made with, as far as the page knows it. */
function registrationScope(): string {
  const view = modelSettingsClient.getState().view;
  const tts = effectiveTarget(view, 'tts');
  return JSON.stringify([
    tts?.providerId ?? '',
    tts?.registryId ?? '',
    tts?.baseUrl ?? '',
    tts?.options ?? null,
    view?.revision ?? null,
  ]);
}

function memoKeyFor(
  voiceId: string,
  request: VoiceRegistrationRequestConfig,
  scope = registrationScope(),
): string {
  return `${scope}::${voiceId}::${request.ttsModelId ?? ''}`;
}

async function getCachedClip(
  voiceId: string,
): Promise<{ base64: string; mimeType: string } | undefined> {
  const row = await db.autoVoiceCache.get(voiceId);
  if (!row) return undefined;
  return { base64: await blobToBase64(row.referenceAudio), mimeType: row.mimeType };
}

/**
 * Ensure the agent's deterministic auto voice is registered for `providerId`,
 * returning its voice id (or undefined when unavailable, so callers fall back
 * to the inline voice-design prompt). Lazy + idempotent: memoized per session,
 * reference clip cached in IndexedDB. register-on-invalid is handled by the
 * endpoint's existence check, which re-registers a GC'd voice from the clip.
 */
export async function ensureRegisteredVoice(
  providerId: string,
  params: { voiceDesign?: VoiceDesign; language?: string },
  request: VoiceRegistrationRequestConfig,
): Promise<string | undefined> {
  if (!params.voiceDesign) return undefined;

  const voiceId = await getDeterministicVoiceId(params.voiceDesign, {
    providerId,
    model: request.ttsModelId,
  });
  const scope = registrationScope();
  const memoKey = memoKeyFor(voiceId, request, scope);
  if (registeredThisSession.has(memoKey)) return voiceId;

  // Coalesce concurrent calls for the same (voiceId, backend) into one request.
  const existing = inFlight.get(memoKey);
  if (existing) return existing;

  const promise = registerOnce(providerId, voiceId, scope, params, request).finally(() =>
    inFlight.delete(memoKey),
  );
  inFlight.set(memoKey, promise);
  return promise;
}

async function registerOnce(
  providerId: string,
  voiceId: string,
  scope: string,
  params: { voiceDesign?: VoiceDesign; language?: string },
  request: VoiceRegistrationRequestConfig,
): Promise<string | undefined> {
  const memoKey = memoKeyFor(voiceId, request, scope);
  const cached = await getCachedClip(voiceId);
  let data: RegisteredVoice;
  try {
    data = await speechRuntime.registerVoice({
      body: {
        voiceId,
        design: params.voiceDesign,
        language: params.language,
        referenceAudio: cached?.base64,
        mimeType: cached?.mimeType,
      },
    });
  } catch (error) {
    if (error instanceof RuntimeApiError) return undefined; // the inline prompt path
    throw error;
  }
  if (data.registered === false) return undefined;
  if (data.referenceAudio && !cached) {
    await db.autoVoiceCache.put({
      voiceId,
      referenceAudio: base64ToBlob(data.referenceAudio, data.mimeType),
      mimeType: data.mimeType || 'audio/wav',
      updatedAt: Date.now(),
    });
  }
  const registeredVoiceId = data.voiceId?.trim() || voiceId;
  clearVoiceBindingUnavailable({ providerId, voiceId });
  clearVoiceBindingUnavailable({ providerId, voiceId: registeredVoiceId });
  registeredThisSession.add(memoKey);
  if (registeredVoiceId !== voiceId) {
    registeredThisSession.add(memoKeyFor(registeredVoiceId, request, scope));
  }
  return registeredVoiceId;
}

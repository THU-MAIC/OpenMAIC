import { Type, type Static, type StaticDecode, type TSchema } from 'typebox';

import { VoiceVerificationRequiredError } from '@/lib/audio/provider-error';
import type { AccountVoice } from '@/lib/audio/types';
import type {
  VoiceRegistrationAdapter,
  VoiceRegistrationConfig,
} from '@/lib/audio/voice-registration';
import { personalVoiceRegistrations } from '@/lib/audio/voice-registration-cache';
import { validateReferenceAudio } from '@/lib/audio/wav-validate';
import { appAttributionHeaders } from '@/lib/config/app-attribution';
import { audioEndpointPolicy, audioProviderFetch } from '@/lib/server/audio-provider-fetch';
import { parseSchema, text } from '@/lib/utils/typebox';

const nullish = <T extends TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));
const voiceSchema = Type.Object({
  voice_id: text({ trim: true, min: 1 }),
  name: nullish(Type.String()),
  category: nullish(Type.String()),
  is_owner: nullish(Type.Boolean()),
  voice_verification: nullish(
    Type.Object({
      requires_verification: Type.Boolean(),
      is_verified: Type.Boolean(),
    }),
  ),
});
const pageSchema = Type.Object({
  voices: Type.Array(voiceSchema),
  has_more: Type.Boolean(),
  next_page_token: nullish(Type.String()),
});
const createdSchema = Type.Object({
  voice_id: text({ trim: true, min: 1 }),
  requires_verification: Type.Boolean(),
});
const deletedSchema = Type.Object({ status: Type.Literal('ok') });
const registerOnce = personalVoiceRegistrations();

function endpoint(baseUrl: string, version: 'v1' | 'v2', path: string): URL {
  const url = new URL(baseUrl);
  const v1 = url.pathname.replace(/\/+$/, '');
  // The speech preset and custom gateways configure the v1 API root.
  const base = version === 'v1' ? v1 : `${v1.replace(/\/v1$/, '')}/v2`;
  url.pathname = `${base}/${path}`;
  url.hash = '';
  return url;
}

function savedVoicesUrl(baseUrl: string): URL {
  const url = endpoint(baseUrl, 'v2', 'voices');
  url.searchParams.set('page_size', '100');
  url.searchParams.set('voice_type', 'saved');
  url.searchParams.set('include_total_count', 'false');
  url.searchParams.delete('next_page_token');
  return url;
}

async function fetchVoiceResponse<T extends TSchema>(
  cfg: VoiceRegistrationConfig,
  url: URL,
  init: RequestInit,
  schema: T,
): Promise<StaticDecode<T>> {
  const key = cfg.apiKey?.trim();
  if (!key) throw new Error('ElevenLabs requires an API key.');
  const response = await audioProviderFetch(
    url.toString(),
    { ...init, headers: { 'xi-api-key': key, ...appAttributionHeaders(url) } },
    { ...audioEndpointPolicy(cfg), rejectRedirects: true },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`ElevenLabs voice request failed (HTTP ${response.status}).`);
  }
  const data = parseSchema(schema, await response.json().catch(() => undefined));
  if (!data.success) throw new Error('Invalid ElevenLabs voice response.');
  return data.data;
}

function requirePersonalAccount(cfg: VoiceRegistrationConfig) {
  if (cfg.managed)
    throw new Error('ElevenLabs account voice management requires personal credentials.');
}

function canDelete(voice: Static<typeof voiceSchema>) {
  return voice.is_owner === true && voice.category === 'cloned';
}

function accountVoice(voice: Static<typeof voiceSchema>): AccountVoice {
  const kind =
    voice.category === 'generated'
      ? 'designed'
      : voice.category === 'cloned' || voice.category === 'professional'
        ? 'clone'
        : 'system';
  return {
    id: voice.voice_id,
    name: voice.name?.trim() || voice.voice_id,
    kind,
    canDeleteRemote: canDelete(voice),
  };
}

export const elevenlabsVoiceRegistrationAdapter: VoiceRegistrationAdapter = {
  supportsRegistration: () => true,
  supportsBootstrapReferenceClip: false,
  resolveRegistrationModel: () => undefined,
  async bootstrapReferenceClip() {
    throw new Error('ElevenLabs voice cloning requires reference audio.');
  },
  // Enrollment takes a display name, not an existing provider voice ID.
  async voiceExists() {
    return 'unknown';
  },
  async registerVoice(cfg, params, signal) {
    signal?.throwIfAborted();
    const audio = Buffer.from(params.referenceAudioBase64, 'base64');
    validateReferenceAudio(audio);
    const name = params.voiceId.trim();
    if (!name) throw new Error('A name is required to create an ElevenLabs voice.');
    return registerOnce(cfg, name, audio, signal, async (registrationSignal) => {
      const form = new FormData();
      form.set('name', name);
      form.append('files', new Blob([audio], { type: 'audio/wav' }), 'reference.wav');
      const created = await fetchVoiceResponse(
        cfg,
        endpoint(cfg.baseUrl, 'v1', 'voices/add'),
        { method: 'POST', body: form, signal: registrationSignal },
        createdSchema,
      );
      if (created.requires_verification) throw new VoiceVerificationRequiredError(created.voice_id);
      return created.voice_id;
    });
  },
  async listVoices(cfg, signal = AbortSignal.timeout(30_000)) {
    requirePersonalAccount(cfg);
    const url = savedVoicesUrl(cfg.baseUrl);
    const voices = new Map<string, AccountVoice>();
    const tokens = new Set<string>();
    // A bad gateway must not turn a cursor loop into unbounded provider calls.
    for (let page = 0; page < 100; page++) {
      const data = await fetchVoiceResponse(cfg, url, { method: 'GET', signal }, pageSchema);
      for (const voice of data.voices) {
        if (
          voice.voice_verification?.requires_verification &&
          !voice.voice_verification.is_verified
        )
          continue;
        voices.set(voice.voice_id, accountVoice(voice));
      }
      if (!data.has_more) return [...voices.values()];
      const token = data.next_page_token;
      if (!token || tokens.has(token)) throw new Error('Invalid ElevenLabs voice pagination.');
      tokens.add(token);
      url.searchParams.set('next_page_token', token);
    }
    throw new Error('ElevenLabs voice list exceeded the pagination limit.');
  },
  async deleteVoice(cfg, voiceId, signal = AbortSignal.timeout(30_000), kind) {
    requirePersonalAccount(cfg);
    if (kind !== 'clone' || !voiceId.trim() || voiceId === '.' || voiceId === '..') {
      throw new Error('Select an owned ElevenLabs instant voice clone to delete.');
    }
    // The v1 detail can omit ownership even for the user's own instant clone.
    const lookup = savedVoicesUrl(cfg.baseUrl);
    lookup.searchParams.set('voice_ids', voiceId);
    const { voices, has_more } = await fetchVoiceResponse(
      cfg,
      lookup,
      { method: 'GET', signal },
      pageSchema,
    );
    if (
      has_more ||
      voices.length !== 1 ||
      voices[0].voice_id !== voiceId ||
      !canDelete(voices[0])
    ) {
      throw new Error('Only instant voice clones owned by this ElevenLabs account can be deleted.');
    }
    const url = endpoint(cfg.baseUrl, 'v1', `voices/${encodeURIComponent(voiceId)}`);
    await fetchVoiceResponse(cfg, url, { method: 'DELETE', signal }, deletedSchema);
  },
};

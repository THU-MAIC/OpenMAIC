import { randomUUID } from 'node:crypto';

import { MINIMAX_CLONE_VOICE_PREFIX } from '@/lib/audio/constants';
import { minimaxEndpoint, minimaxStatusCode } from '@/lib/audio/minimax';
import { voiceHttpError, VoiceRefusedError } from '@/lib/audio/provider-error';
import type { AccountVoice } from '@/lib/audio/types';
import type {
  VoiceRegistrationAdapter,
  VoiceRegistrationConfig,
} from '@/lib/audio/voice-registration';
import { personalVoiceRegistrations } from '@/lib/audio/voice-registration-cache';
import {
  MINIMAX_MIN_REFERENCE_DURATION_SECONDS,
  validateReferenceAudio,
} from '@/lib/audio/wav-validate';
import { appAttributionHeaders } from '@/lib/config/app-attribution';
import { audioEndpointPolicy, audioProviderFetch } from '@/lib/server/audio-provider-fetch';

interface MiniMaxVoice {
  voice_id?: string;
  voice_name?: string | null;
  description?: string[] | null;
}

interface MiniMaxResponse {
  base_resp?: { status_code?: number | string };
  file?: { file_id?: string };
  input_sensitive?: boolean | { type?: number } | null;
  system_voice?: MiniMaxVoice[] | null;
  voice_cloning?: MiniMaxVoice[] | null;
  voice_generation?: MiniMaxVoice[] | null;
}

/** The refusals the user can do something about, by MiniMax's status code. */
const voiceRefusals: Record<number, { code: string; hint?: string }> = {
  1002: { code: 'RATE_LIMITED' },
  1004: { code: 'PROVIDER_AUTH_FAILED', hint: 'Check the API key and regional endpoint.' },
  1008: { code: 'PROVIDER_QUOTA_EXHAUSTED' },
  2038: {
    code: 'VOICE_ACCOUNT_UNVERIFIED',
    hint: 'Voice cloning requires MiniMax account verification.',
  },
  2051: { code: 'VOICE_SAMPLE_UNCLEAR', hint: 'Use a clearer reference recording.' },
  2052: { code: 'VOICE_ACCOUNT_FULL', hint: 'The MiniMax account has no free voice slots.' },
  2056: { code: 'PROVIDER_QUOTA_EXHAUSTED' },
};

async function post(
  cfg: VoiceRegistrationConfig,
  path: string,
  body: string | FormData,
  signal?: AbortSignal,
): Promise<MiniMaxResponse> {
  const apiKey = cfg.apiKey?.trim();
  if (!apiKey) throw new Error('MiniMax requires an API key');
  const url = minimaxEndpoint(cfg.baseUrl, path);
  const res = await audioProviderFetch(
    url,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...appAttributionHeaders(url),
      },
      body,
      signal,
    },
    audioEndpointPolicy(cfg),
  );
  const text = await res.text();
  let data: MiniMaxResponse | undefined;
  try {
    // MiniMax's file_id is an int64. Node 22 exposes the JSON source token before
    // rounding to a JS number, so the clone call can forward the exact ID.
    data = JSON.parse(text, (key, value: unknown, context?: { source: string }) =>
      key === 'file_id' && typeof value === 'number' ? context?.source : value,
    );
  } catch {
    // A gateway may return HTML or an empty body on an HTTP failure.
  }
  const code = minimaxStatusCode(data?.base_resp?.status_code);
  if (code !== undefined && code !== 0) {
    const refusal = voiceRefusals[code];
    const hint = refusal?.hint ? ` ${refusal.hint}` : '';
    const message = `MiniMax ${path} failed (code ${code}).${hint}`;
    throw refusal ? new VoiceRefusedError(refusal.code, message) : new Error(message);
  }
  if (!res.ok) throw voiceHttpError(res.status, `MiniMax ${path} failed (HTTP ${res.status})`);
  if (!data || code !== 0) throw new Error(`Invalid MiniMax ${path} response`);
  return data;
}

function accountVoices(
  voices: MiniMaxVoice[] | null | undefined,
  kind: AccountVoice['kind'],
): AccountVoice[] {
  if (voices == null) return [];
  if (!Array.isArray(voices)) throw new Error('Invalid MiniMax get_voice response');
  return voices.flatMap((voice) => {
    const id = typeof voice?.voice_id === 'string' ? voice.voice_id.trim() : '';
    if (!id) return [];
    const name = typeof voice.voice_name === 'string' ? voice.voice_name.trim() : '';
    const description = Array.isArray(voice.description)
      ? voice.description.find((item) => typeof item === 'string' && item.trim())
      : undefined;
    return [{ id, name: name || description?.trim() || id, kind }];
  });
}

function requirePersonalAccount(cfg: VoiceRegistrationConfig): void {
  if (cfg.managed)
    throw new Error('MiniMax account voice management requires personal credentials');
}

async function createVoice(
  cfg: VoiceRegistrationConfig,
  audio: Buffer<ArrayBuffer>,
  signal?: AbortSignal,
): Promise<string> {
  const upload = new FormData();
  upload.set('purpose', 'voice_clone');
  upload.set('file', new Blob([audio], { type: 'audio/wav' }), 'reference.wav');
  const { file } = await post(cfg, 'files/upload', upload, signal);
  signal?.throwIfAborted();
  const fileId = file?.file_id;
  if (typeof fileId !== 'string' || !/^[1-9]\d*$/.test(fileId)) {
    throw new Error('MiniMax upload returned an invalid file_id');
  }
  // MiniMax reserves IDs even after deletion. A local display name may be
  // reused or contain any script. The clone endpoint expects an integer file_id.
  const voiceId = `${MINIMAX_CLONE_VOICE_PREFIX}${randomUUID()}`;
  const result = await post(
    cfg,
    'voice_clone',
    `{"file_id":${fileId},"voice_id":${JSON.stringify(voiceId)}}`,
    signal,
  );
  const check = result.input_sensitive;
  if (typeof check === 'object' ? check?.type : check) {
    throw new VoiceRefusedError(
      'VOICE_SAMPLE_REJECTED',
      'MiniMax rejected the reference sample during its content check',
    );
  }
  return voiceId;
}

const registerOnce = personalVoiceRegistrations();

export const minimaxVoiceRegistrationAdapter: VoiceRegistrationAdapter = {
  minReferenceDurationSeconds: MINIMAX_MIN_REFERENCE_DURATION_SECONDS,
  supportsRegistration: () => true,
  resolveRegistrationModel: () => undefined,
  supportsBootstrapReferenceClip: false,
  async bootstrapReferenceClip() {
    throw new Error('MiniMax voice cloning requires reference audio');
  },
  // MiniMax only offers account-wide discovery, which omits unactivated clones.
  // A registration's free-text name must never select an existing cloud voice.
  async voiceExists() {
    return 'unknown';
  },
  async registerVoice(cfg, params, signal) {
    signal?.throwIfAborted();
    const audio = Buffer.from(params.referenceAudioBase64, 'base64');
    validateReferenceAudio(audio, MINIMAX_MIN_REFERENCE_DURATION_SECONDS);
    return registerOnce(cfg, params.voiceId, audio, signal, (registrationSignal) =>
      createVoice(cfg, audio, registrationSignal),
    );
  },
  async listVoices(cfg, signal) {
    requirePersonalAccount(cfg);
    const data = await post(cfg, 'get_voice', JSON.stringify({ voice_type: 'all' }), signal);
    return [
      ...accountVoices(data.system_voice, 'system'),
      ...accountVoices(data.voice_cloning, 'clone'),
      ...accountVoices(data.voice_generation, 'designed'),
    ];
  },
  async deleteVoice(cfg, voiceId, signal, kind) {
    requirePersonalAccount(cfg);
    if (kind !== 'clone' && kind !== 'designed') {
      throw new Error('Select a cloned or designed MiniMax voice to delete');
    }
    const voiceType = kind === 'clone' ? 'voice_cloning' : 'voice_generation';
    await post(
      cfg,
      'delete_voice',
      JSON.stringify({ voice_type: voiceType, voice_id: voiceId }),
      signal,
    );
  },
};

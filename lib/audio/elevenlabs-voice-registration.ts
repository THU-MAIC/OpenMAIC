import { z } from 'zod';

import { voiceHttpError, VoiceVerificationRequiredError } from '@/lib/audio/provider-error';
import type { AccountVoice } from '@/lib/audio/types';
import type {
  VoiceRegistrationAdapter,
  VoiceRegistrationConfig,
} from '@/lib/audio/voice-registration';
import { personalVoiceRegistrations } from '@/lib/audio/voice-registration-cache';
import { validateReferenceAudio } from '@/lib/audio/wav-validate';
import { appAttributionHeaders } from '@/lib/config/app-attribution';
import { audioEndpointPolicy, audioProviderFetch } from '@/lib/server/audio-provider-fetch';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_VOICE_LIST_PAGES = 100;
const VOICE_LIST_PAGE_SIZE = '100';

const voiceVerificationSchema = z.object({
  requires_verification: z.boolean(),
  is_verified: z.boolean(),
});

const remoteVoiceSchema = z.object({
  voice_id: z.string().trim().min(1),
  name: z.string().nullish(),
  category: z.string().nullish(),
  is_owner: z.boolean().nullish(),
  voice_verification: voiceVerificationSchema.nullish(),
});

const voiceListPageSchema = z.object({
  voices: z.array(remoteVoiceSchema),
  has_more: z.boolean(),
  next_page_token: z.string().nullish(),
});

const voiceCreatedSchema = z.object({
  voice_id: z.string().trim().min(1),
  requires_verification: z.boolean(),
});

const voiceDeletedSchema = z.object({
  status: z.literal('ok'),
});

type RemoteVoice = z.infer<typeof remoteVoiceSchema>;

const deduplicatedEnrollment = personalVoiceRegistrations();

function buildApiUrl(baseUrl: string, apiVersion: 'v1' | 'v2', resourcePath: string): URL {
  const target = new URL(baseUrl);
  const normalizedBase = target.pathname.replace(/\/+$/, '');
  const versionedRoot =
    apiVersion === 'v1' ? normalizedBase : `${normalizedBase.replace(/\/v1$/, '')}/v2`;
  const cleanResource = resourcePath.replace(/^\/+/, '');
  target.pathname = `${versionedRoot}/${cleanResource}`;
  target.hash = '';
  return target;
}

function buildSavedVoicesUrl(baseUrl: string, filterVoiceId?: string): URL {
  const target = buildApiUrl(baseUrl, 'v2', 'voices');
  target.searchParams.set('page_size', VOICE_LIST_PAGE_SIZE);
  target.searchParams.set('voice_type', 'saved');
  target.searchParams.set('include_total_count', 'false');
  target.searchParams.delete('next_page_token');
  if (filterVoiceId !== undefined) {
    target.searchParams.set('voice_ids', filterVoiceId);
  }
  return target;
}

function assertPersonalCredentials(config: VoiceRegistrationConfig): void {
  if (config.managed) {
    throw new Error('ElevenLabs account voice management requires personal credentials.');
  }
}

function requireApiKey(config: VoiceRegistrationConfig): string {
  const trimmedKey = config.apiKey?.trim();
  if (!trimmedKey) {
    throw new Error('ElevenLabs requires an API key.');
  }
  return trimmedKey;
}

function isOwnedInstantClone(voice: RemoteVoice): boolean {
  return voice.is_owner === true && voice.category === 'cloned';
}

function isPendingVerification(voice: RemoteVoice): boolean {
  return Boolean(
    voice.voice_verification?.requires_verification && !voice.voice_verification.is_verified,
  );
}

function classifyAccountVoice(voice: RemoteVoice): AccountVoice {
  let kind: AccountVoice['kind'] = 'system';
  if (voice.category === 'generated') {
    kind = 'designed';
  } else if (voice.category === 'cloned' || voice.category === 'professional') {
    kind = 'clone';
  }

  return {
    id: voice.voice_id,
    name: voice.name?.trim() || voice.voice_id,
    kind,
    canDeleteRemote: isOwnedInstantClone(voice),
  };
}

async function sendJsonRequest<T>(
  config: VoiceRegistrationConfig,
  url: URL,
  init: RequestInit,
  schema: z.ZodType<T>,
): Promise<T> {
  const apiKey = requireApiKey(config);
  const response = await audioProviderFetch(
    url.toString(),
    {
      ...init,
      headers: {
        'xi-api-key': apiKey,
        ...appAttributionHeaders(url),
      },
    },
    {
      ...audioEndpointPolicy(config),
      rejectRedirects: true,
    },
  );

  if (!response.ok) {
    await response.body?.cancel();
    throw voiceHttpError(
      response.status,
      `ElevenLabs voice request failed (HTTP ${response.status}).`,
    );
  }

  const parsedPayload = await response.json().catch(() => undefined);
  const validated = schema.safeParse(parsedPayload);
  if (!validated.success) {
    throw new Error('Invalid ElevenLabs voice response.');
  }
  return validated.data;
}

type EnrollVoiceParams = Parameters<VoiceRegistrationAdapter['registerVoice']>[1];

async function enrollVoice(
  config: VoiceRegistrationConfig,
  params: EnrollVoiceParams,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();

  const wavBytes = Buffer.from(params.referenceAudioBase64, 'base64');
  validateReferenceAudio(wavBytes);

  const displayName = params.voiceId.trim();
  if (!displayName) {
    throw new Error('A name is required to create an ElevenLabs voice.');
  }

  return deduplicatedEnrollment(config, displayName, wavBytes, signal, async (enrollSignal) => {
    const body = new FormData();
    body.set('name', displayName);
    body.append('files', new Blob([wavBytes], { type: 'audio/wav' }), 'reference.wav');

    const created = await sendJsonRequest(
      config,
      buildApiUrl(config.baseUrl, 'v1', 'voices/add'),
      { method: 'POST', body, signal: enrollSignal },
      voiceCreatedSchema,
    );

    if (created.requires_verification) {
      throw new VoiceVerificationRequiredError(created.voice_id);
    }
    return created.voice_id;
  });
}

async function fetchAccountVoices(
  config: VoiceRegistrationConfig,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
): Promise<AccountVoice[]> {
  assertPersonalCredentials(config);

  const pageUrl = buildSavedVoicesUrl(config.baseUrl);
  const byId = new Map<string, AccountVoice>();
  const seenCursors = new Set<string>();

  for (let pageIndex = 0; pageIndex < MAX_VOICE_LIST_PAGES; pageIndex += 1) {
    const page = await sendJsonRequest(
      config,
      pageUrl,
      { method: 'GET', signal },
      voiceListPageSchema,
    );

    for (const voice of page.voices) {
      if (isPendingVerification(voice)) continue;
      byId.set(voice.voice_id, classifyAccountVoice(voice));
    }

    if (!page.has_more) {
      return Array.from(byId.values());
    }

    const cursor = page.next_page_token;
    if (!cursor || seenCursors.has(cursor)) {
      throw new Error('Invalid ElevenLabs voice pagination.');
    }
    seenCursors.add(cursor);
    pageUrl.searchParams.set('next_page_token', cursor);
  }

  throw new Error('ElevenLabs voice list exceeded the pagination limit.');
}

async function removeOwnedClone(
  config: VoiceRegistrationConfig,
  voiceId: string,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  kind?: AccountVoice['kind'],
): Promise<void> {
  assertPersonalCredentials(config);

  const trimmedId = voiceId.trim();
  if (kind !== 'clone' || !trimmedId || trimmedId === '.' || trimmedId === '..') {
    throw new Error('Select an owned ElevenLabs instant voice clone to delete.');
  }

  const verificationUrl = buildSavedVoicesUrl(config.baseUrl, voiceId);
  const verification = await sendJsonRequest(
    config,
    verificationUrl,
    { method: 'GET', signal },
    voiceListPageSchema,
  );

  const singleMatch =
    !verification.has_more &&
    verification.voices.length === 1 &&
    verification.voices[0].voice_id === voiceId &&
    isOwnedInstantClone(verification.voices[0]);

  if (!singleMatch) {
    throw new Error('Only instant voice clones owned by this ElevenLabs account can be deleted.');
  }

  const deleteUrl = buildApiUrl(config.baseUrl, 'v1', `voices/${encodeURIComponent(voiceId)}`);
  await sendJsonRequest(config, deleteUrl, { method: 'DELETE', signal }, voiceDeletedSchema);
}

export const elevenlabsVoiceRegistrationAdapter: VoiceRegistrationAdapter = {
  supportsRegistration: () => true,
  supportsBootstrapReferenceClip: false,
  resolveRegistrationModel: () => undefined,
  async bootstrapReferenceClip() {
    throw new Error('ElevenLabs voice cloning requires reference audio.');
  },
  async voiceExists() {
    return 'unknown';
  },
  registerVoice: enrollVoice,
  listVoices: fetchAccountVoices,
  deleteVoice: removeOwnedClone,
};

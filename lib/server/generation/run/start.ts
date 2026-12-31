/**
 * Starting a run, for the Runtime's `POST /v1/generations`: the checks a run
 * must pass before it exists, the create under the owner's limits, and the
 * runner's wake-up.
 */
import { extractionRefused } from '@/lib/persistence/material-extraction-format';
import { readOwnerProfilePart } from '@/lib/persistence/owner-profiles';
import { assertWorkspaceModelsAuthorized } from '@/lib/server/model-config/runtime';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { MODEL_SLOTS, type SlotId } from '@/lib/config/model-slots';
import {
  hostErrorCode,
  type ErrorCode,
  type HostErrorCode,
} from '@/runtime/contract/schema/error-codes';
import { resolveAgentsForOwner, UnknownAgentsError } from '@/lib/server/agents/registry';
import { getVoiceRegistrationAdapter } from '@/lib/audio/voice-registration';
import { clipVoice } from '@/lib/server/generation/run/narration-voice';
import { pickNarratorAgent } from '@/lib/audio/agent-voice-options';
import type { TTSProviderId } from '@/lib/audio/types';
import {
  ClassroomMaterialsRejectedError,
  resolveClassroomMaterials,
} from '@/lib/server/classroom-materials';
import { HostRefusedError } from '@/lib/server/generation-run-hooks/admission';
import { authorizeGenerationStart } from '@/lib/server/generation-run-hooks/runtime';
import type {
  GenerationRunLimits,
  GenerationStartOrigin,
} from '@/lib/server/generation-run-hooks/types';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import {
  resolveMediaSlot,
  WorkspaceEndpointError,
  type MediaConnection,
} from '@/lib/server/model-config/media';
import {
  backgroundWorkspaceId,
  SlotDisabledError,
  SlotUnassignedError,
} from '@/lib/server/model-config/runtime';
import { extractionFailureMessage } from '@/lib/types/material-extraction-failure';

import { generationRunConfig } from './config';
import { wakeGenerationRunner } from './runner';
import {
  ActiveRunLimitError,
  createGenerationRunOnce,
  findStartedGenerationRun,
  generateRunId,
  provider,
  WaitingRunLimitError,
  type CreateRunOptions,
  type RunLimits,
  type StartResult,
  type StoredRun,
} from './store';
import type { GenerationRunInput } from './types';

export const GENERATION_MODEL_SLOTS: readonly SlotId[] = [
  ...MODEL_SLOTS.filter((slot) => slot.id.startsWith('course.')).map((slot) => slot.id as SlotId),
  'image',
  'video',
  'tts',
  'webSearch',
];

/** A start refused for a reason the caller can act on; the message is caller-facing. */
export interface StartRefusal {
  code: ErrorCode | HostErrorCode;
  status: number;
  message: string;
  /** Headers the refusal carries (a host's refusal may set them). */
  headers?: Headers;
}

export const QWEN_VOICE_SETTINGS_URL = '/?settings=tts';

export class QwenVoiceRecloneRequiredError extends Error {
  readonly code = 'QWEN_VC_RECLONE_REQUIRED';
  readonly status = 400;
  readonly settingsUrl = QWEN_VOICE_SETTINGS_URL;

  constructor(
    readonly voiceName: string,
    readonly agentName?: string,
  ) {
    super(
      agentName
        ? `Voice "${voiceName}" bound to narrator "${agentName}" is incompatible with the current clone target. ` +
            `Change that agent's voice in Settings before starting generation: ${QWEN_VOICE_SETTINGS_URL} ` +
            `If TTS Settings are unavailable, contact your administrator.`
        : `Saved voice "${voiceName}" is incompatible with the current clone target. ` +
            `Re-clone it in Settings before starting generation: ${QWEN_VOICE_SETTINGS_URL} ` +
            `If TTS Settings are unavailable, contact your administrator.`,
    );
    this.name = 'QwenVoiceRecloneRequiredError';
  }
}

export interface NarratorVoiceCandidate {
  providerId: string;
  voiceId: string;
  name?: string;
  agentName?: string;
}

export function assertNarratorVoiceCompatibility(
  candidates: readonly NarratorVoiceCandidate[],
  configuredVoices: readonly { id: string }[] | undefined,
): void {
  for (const candidate of candidates) {
    try {
      getVoiceRegistrationAdapter(candidate.providerId)?.assertVoiceCompatible?.(
        candidate.voiceId,
        configuredVoices,
      );
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'QWEN_VC_RECLONE_REQUIRED') {
        throw new QwenVoiceRecloneRequiredError(
          candidate.name?.trim() || candidate.voiceId,
          candidate.agentName?.trim() || undefined,
        );
      }
      throw error;
    }
  }
}

type VoiceClipInput = Parameters<typeof clipVoice>[0];

export function collectNarratorVoiceCandidates(input: {
  mode: GenerationRunInput['agents']['mode'];
  target: VoiceClipInput['target'];
  preference?: GenerationRunInput['voice'];
  narrator?: { name: string; voiceConfig?: VoiceClipInput['bound'] };
}): NarratorVoiceCandidate[] {
  const candidates: NarratorVoiceCandidate[] = [];
  const seen = new Set<string>();
  const addCandidate = (bound: VoiceClipInput['bound']) => {
    const chosen = clipVoice({
      target: input.target,
      preference: input.preference,
      bound,
      unavailable: new Set(),
    })?.voice;
    if (!chosen) return;
    const key = `${chosen.providerId}\0${chosen.voiceId}`;
    if (seen.has(key)) return;
    seen.add(key);
    const matchesPreference =
      input.preference?.providerId === chosen.providerId &&
      input.preference.voiceId === chosen.voiceId;
    const matchesNarrator =
      bound?.providerId === chosen.providerId && bound.voiceId === chosen.voiceId;
    candidates.push({
      providerId: chosen.providerId,
      voiceId: chosen.voiceId,
      name: matchesPreference ? input.preference?.name : undefined,
      agentName: matchesNarrator ? input.narrator?.name : undefined,
    });
  };

  if (input.mode === 'auto') {
    // Successful auto profile generation pins the generated narrator to input.voice.
    addCandidate(undefined);
    if (input.narrator?.voiceConfig) {
      // Fallback when auto profile generation fails uses the preset narrator binding.
      addCandidate(input.narrator.voiceConfig);
    }
    return candidates;
  }

  addCandidate(input.narrator?.voiceConfig);
  return candidates;
}

async function validateQwenNarratorVoices(
  ownerId: string,
  input: GenerationRunInput,
  agents: Awaited<ReturnType<typeof resolveAgentsForOwner>>,
): Promise<void> {
  const narrator = pickNarratorAgent(agents);
  const hasCompatibleVoiceAdapter = [
    input.voice?.providerId,
    narrator?.voiceConfig?.providerId,
  ].some(
    (providerId) =>
      !!providerId && !!getVoiceRegistrationAdapter(providerId)?.assertVoiceCompatible,
  );
  if (!hasCompatibleVoiceAdapter) return;

  let connection: MediaConnection;
  try {
    connection = await resolveMediaSlot('tts', {
      workspaceId: await backgroundWorkspaceId(ownerId),
    });
  } catch (error) {
    if (error instanceof SlotDisabledError || error instanceof SlotUnassignedError) return;
    throw error;
  }
  const candidates = collectNarratorVoiceCandidates({
    mode: input.agents.mode,
    target: {
      connection,
      providerId: connection.providerId as TTSProviderId,
      modelId: connection.modelId,
    },
    preference: input.voice,
    narrator: narrator ? { name: narrator.name, voiceConfig: narrator.voiceConfig } : undefined,
  });
  if (candidates.length === 0) return;
  assertNarratorVoiceCompatibility(candidates, connection.voices);
}

/** The refusal `error` (thrown by {@link startGenerationRunOnce}) answers with, or null for a fault. */
export function startRefusal(error: unknown): StartRefusal | null {
  if (error instanceof ModelAuthorizationError)
    return { code: error.code, status: error.httpStatus, message: error.message };
  if (error instanceof ClassroomMaterialsRejectedError || error instanceof UnknownAgentsError) {
    return { code: 'INVALID_REQUEST', status: 400, message: error.message };
  }
  if (error instanceof QwenVoiceRecloneRequiredError) {
    return { code: error.code, status: error.status, message: error.message };
  }
  // A document or speech service this workspace may not use.
  if (error instanceof WorkspaceEndpointError) {
    return { code: 'INVALID_URL', status: 403, message: error.message };
  }
  if (error instanceof ActiveRunLimitError || error instanceof WaitingRunLimitError) {
    return { code: 'ACTIVE_RUN_LIMIT', status: 429, message: error.message };
  }
  // The host's own refusal, with its own code.
  if (error instanceof HostRefusedError) {
    return {
      code: hostErrorCode(error.code),
      status: error.status,
      message: error.message,
      headers: error.headers,
    };
  }
  return null;
}

/** The caller and headers a start came from, for the host's `authorizeStart`. */
export interface StartRequest {
  principal: OwnerPrincipal;
  headers: Headers;
  origin: GenerationStartOrigin;
}

/**
 * Create a run of `ownerId` (the request's own owner) and wake the runner,
 * once per `commandId` (the Runtime contract's `Idempotency-Key`): a repeat
 * answers the run the key started, and none of the checks, limits or the host
 * is asked again. Two at once can both ask the host, and create one run. The
 * materials and preset agents are checked up front so a run never fails late
 * for these reasons (the material-analysis step checks the materials again).
 * The host's `authorizeStart` is asked last, before the transaction that
 * creates the run and decides the owner's limits. Throws what
 * {@link startRefusal} maps, a `RunCommandConflictError` (`command-reused`)
 * for a key the owner used for another command or another input, or a fault.
 */
export async function startGenerationRunOnce(
  ownerId: string,
  input: GenerationRunInput,
  commandId: string,
  start: StartRequest,
): Promise<StartResult> {
  // Before the checks, which a repeat must not be refused by; the create
  // looks again under the owner's lock.
  const started = await findStartedGenerationRun(ownerId, input, commandId);
  if (started) return started;
  await checkStart(ownerId, input);
  let options: CreateRunOptions;
  try {
    options = await admitStart(ownerId, input, start);
  } catch (error) {
    // Neither the limits nor the host refuse the repeat of a start accepted meanwhile.
    const accepted = await findStartedGenerationRun(ownerId, input, commandId);
    if (accepted) return accepted;
    throw error;
  }
  const result = await createGenerationRunOnce(ownerId, input, commandId, options);
  wakeGenerationRunner();
  return result;
}

/** The input of a start that says nothing about the learner, with what the owner's profile says. */
async function withStoredProfile(
  ownerId: string,
  input: GenerationRunInput,
  principal: OwnerPrincipal,
): Promise<GenerationRunInput> {
  // An owner several people share has no profile, and a media-only run has no use for one.
  if (input.learnerProfile || input.media || principal.kind === 'shared') return input;
  const { pool } = await provider();
  const { value } = await readOwnerProfilePart(pool, ownerId, 'profile');
  const nickname = value.nickname?.trim();
  const bio = value.bio?.trim();
  if (!nickname && !bio) return input;
  return {
    ...input,
    learnerProfile: { ...(nickname ? { nickname } : {}), ...(bio ? { bio } : {}) },
  };
}

/** The checks of a start that need neither the limits nor the host. */
async function checkStart(ownerId: string, input: GenerationRunInput): Promise<void> {
  const agentIds =
    input.agents.mode === 'preset' ? input.agents.agentIds : (input.agents.presetAgentIds ?? []);
  const agents = agentIds.length > 0 ? await resolveAgentsForOwner(ownerId, agentIds) : [];
  await validateQwenNarratorVoices(ownerId, input, agents);
  await assertWorkspaceModelsAuthorized(ownerId, GENERATION_MODEL_SLOTS);
  if (input.materialIds.length > 0) {
    const materials = await resolveClassroomMaterials(ownerId, input.materialIds, {
      forward: false,
    });
    if (materials.some(extractionRefused)) {
      throw new ClassroomMaterialsRejectedError(extractionFailureMessage('refused'));
    }
  }
}

/** The limits the host gave the owner, and the installation's own for those it did not. */
export function ownerRunLimits({ maxActive, maxWaiting }: GenerationRunLimits = {}): RunLimits {
  const config = generationRunConfig();
  const limit = (given: number | null | undefined, own: number) =>
    given === null ? Infinity : (given ?? own);
  return {
    maxActiveRunsPerOwner: limit(maxActive, config.maxActiveRunsPerOwner),
    maxWaitingRunsPerOwner: limit(maxWaiting, config.maxWaitingRunsPerOwner),
  };
}

/**
 * Ask the host about a command that puts an existing run back to work: every
 * confirmation and Retry goes through here. Answers and throws as
 * {@link authorizeGenerationStart}.
 */
export function admitRunCommand(
  action: 'confirm-outline' | 'retry',
  run: StoredRun,
  { principal, headers, origin }: StartRequest,
  media?: { elementId: string },
) {
  return authorizeGenerationStart({
    action,
    runId: run.id,
    ...(media && { media }),
    attributes: run.hostAttributes ?? {},
    principal,
    ownerId: principal.ownerId,
    input: run.input,
    headers,
    origin,
  });
}

/** The id and the limits of the run to create, with what the host attached when it admitted it. */
export async function admitStart(
  ownerId: string,
  input: GenerationRunInput,
  start: StartRequest,
): Promise<CreateRunOptions> {
  const id = generateRunId();
  const prepared = await withStoredProfile(ownerId, input, start.principal);
  // Before the limits, which the host may set for this owner; the create decides them.
  const admission = await authorizeGenerationStart({
    action: 'start',
    runId: id,
    principal: start.principal,
    ownerId,
    input: prepared,
    headers: start.headers,
    origin: start.origin,
  });
  return {
    id,
    ...ownerRunLimits(admission?.limits),
    attributes: admission && (admission.attributes ?? {}),
    prepared,
  };
}

/**
 * What the preview says about the step a run paused at, and the classroom on
 * the failed scene's card: a sentence chosen by the step and the error code
 * the run recorded for it. The run's own message is for technical details.
 */
import { errorText, hostErrorText } from '@/lib/i18n/error-text';
import type { GenerationRunFailure } from '@/lib/server/generation/run/types';

export type FailureText =
  | { key: string; fallback?: string }
  | { text: string }
  /** The sentence of `code`, or the step's general one. */
  | { code: string | undefined; general: string };

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** `code` is the failure's own: a sentence the host has for it comes before any other. */
export function translateFailureText(text: FailureText, t: Translate, code?: string): string {
  const host = hostErrorText(t, code);
  if (host) return host;
  if ('general' in text) return errorText(t, text.code, text.general);
  return 'key' in text ? t(text.key, { defaultValue: text.fallback }) : text.text;
}

/** The guidance for a provider account that needs its owner, or has no plan or balance left. */
export function providerFailureText(failure: {
  errorCode?: string;
  messageKey?: string;
  message?: string;
}): FailureText | undefined {
  if (failure.errorCode === 'PROVIDER_ACTION_REQUIRED' && failure.message) {
    return failure.messageKey
      ? { key: failure.messageKey, fallback: failure.message }
      : { text: failure.message };
  }
  if (
    failure.errorCode === 'PROVIDER_QUOTA_EXHAUSTED' ||
    failure.errorCode === 'PLAN_CONNECTION_EXPIRED'
  )
    return { key: `errors.${failure.errorCode}` };
}

/**
 * The owner's asset pool had no room for what the run produced. Checked before
 * the step, because the sentence is the same wherever the run ran out.
 */
export function storageFullText(failure: { errorCode?: string }): FailureText | undefined {
  if (failure.errorCode === 'ASSET_QUOTA_EXCEEDED') return { key: 'generation.storageFull' };
  return undefined;
}

export function isNarrationFailureStep(step: string | null | undefined): boolean {
  return typeof step === 'string' && /^scene:\d+:narration$/.test(step);
}

/**
 * The guidance for the classroom's pending scene card, which shows the first
 * scene not yet produced. Only the scene the paused run stopped at gets it: a
 * scene the run went on past failed for its own reason and keeps the card's
 * general text.
 */
export function pendingSceneFailureText(
  failure:
    | (Pick<GenerationRunFailure, 'errorCode' | 'messageKey'> & {
        readonly step?: string | null;
        readonly message?: string;
        readonly outlineId: string | null;
      })
    | null
    | undefined,
  pendingOutlineId: string | undefined,
): FailureText | undefined {
  if (!failure?.outlineId || failure.outlineId !== pendingOutlineId) return undefined;
  if (failure.errorCode === 'QWEN_VC_RECLONE_REQUIRED') {
    return { key: 'generation.qwenCloneNewGenerationHint' };
  }
  const storage = storageFullText(failure);
  if (storage) return storage;
  const provider = providerFailureText(failure);
  if (provider) return provider;
  if (isNarrationFailureStep(failure.step)) return { key: 'generation.speechFailed' };
  return sceneFailureText(failure);
}

/** What a failed scene step (content, actions) says. */
export function sceneFailureText(failure: {
  message?: string;
  errorCode?: string;
  messageKey?: string;
}): FailureText {
  const storage = storageFullText(failure);
  if (storage) return storage;
  const provider = providerFailureText(failure);
  if (provider) return provider;
  if (failure.errorCode === 'GENERATION_FAILED') {
    return { key: 'generation.sceneGenerateInvalidResponse' };
  }
  return { code: failure.errorCode, general: 'generation.sceneGenerateFailed' };
}

export function runFailureText(
  failure: Pick<GenerationRunFailure, 'step' | 'message' | 'errorCode' | 'messageKey'>,
): FailureText {
  if (failure.errorCode === 'QWEN_VC_RECLONE_REQUIRED')
    return { key: 'generation.qwenCloneNewGenerationHint' };
  const storage = storageFullText(failure);
  if (storage) return storage;
  const provider = providerFailureText(failure);
  if (provider) return provider;
  const step = failure.step ?? '';
  if (step === 'material-analysis') return { key: 'generation.courseMaterialParseFailed' };
  if (step === 'research') {
    // The other codes speak of the model service, which the search is not.
    return failure.errorCode === 'MISSING_API_KEY'
      ? { key: 'errors.MISSING_API_KEY' }
      : { key: 'generation.webSearchFailed' };
  }
  if (step === 'outline') {
    return { code: failure.errorCode, general: 'generation.outlineGenerateFailed' };
  }
  if (isNarrationFailureStep(step)) return { key: 'generation.speechFailed' };
  if (step.startsWith('scene:')) return sceneFailureText(failure);
  return { code: failure.errorCode, general: 'upload.generateFailed' };
}

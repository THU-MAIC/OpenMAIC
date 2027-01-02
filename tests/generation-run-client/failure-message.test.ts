import { createInstance } from 'i18next';
import { describe, expect, it } from 'vitest';

import enUS from '@/lib/i18n/locales/en-US.json';
import itIT from '@/lib/i18n/locales/it-IT.json';
import zhCN from '@/lib/i18n/locales/zh-CN.json';
import { applyRunEvent, viewFromSnapshot } from '@/lib/generation-run-client/reducer';
import {
  isNarrationFailureStep,
  pendingSceneFailureText,
  runFailureText,
  translateFailureText,
} from '@/lib/generation-run-client/failure-message';
import { RunApiError, runErrorText } from '@/lib/generation-run-client/api';

import { event, snapshot } from './fixtures';

describe('what a paused run says', () => {
  it('directs a paused narration run to a new generation after re-cloning', () => {
    expect(
      runFailureText({
        step: 'scene:0:narration',
        errorCode: 'QWEN_VC_RECLONE_REQUIRED',
        message: 'QWEN_VC_RECLONE_REQUIRED',
      }),
    ).toEqual({ key: 'generation.qwenCloneNewGenerationHint' });
    expect(enUS.generation.qwenCloneNewGenerationHint).toContain('start a new generation');
    expect(enUS.generation.qwenCloneNewGenerationHint).not.toMatch(/retry/i);
    expect(itIT.generation.qwenCloneNewGenerationHint).toContain('avvia una nuova generazione');
    expect(itIT.generation.qwenCloneNewGenerationHint).not.toMatch(/riprov/i);
  });

  it('shows translated recovery guidance for QWEN_VC_RECLONE_REQUIRED start refusals', async () => {
    const i18n = createInstance();
    await i18n.init({
      lng: 'en-US',
      resources: { 'en-US': { translation: enUS } },
      interpolation: { escapeValue: false },
    });

    const text = runErrorText(
      new RunApiError(
        400,
        'QWEN_VC_RECLONE_REQUIRED',
        'raw server detail',
        'upload.generateFailed',
      ),
      i18n.t,
      'upload.generateFailed',
    );
    expect(text).toBe(enUS.errors.QWEN_VC_RECLONE_REQUIRED);
    expect(text).toMatch(/narrator agent/i);
    expect(text).toMatch(/administrator/i);
  });

  const at = (step: string, extra: Record<string, unknown> = {}) =>
    runFailureText({ step, message: 'raw message', ...extra });

  it.each([
    null,
    'material-analysis',
    'research',
    'outline',
    'scene:0:content',
    'scene:1:actions',
    'scene:2:narration',
  ])('shows the provider quota guidance at %s instead of the provider message', (step) => {
    expect(
      runFailureText({
        step,
        errorCode: 'PROVIDER_QUOTA_EXHAUSTED',
        message: 'raw provider message',
      }),
    ).toEqual({
      key: 'errors.PROVIDER_QUOTA_EXHAUSTED',
    });
  });

  it('says that the connection of a plan expired, whichever step met it', () => {
    for (const step of ['research', 'outline', 'scene:0:content', 'scene:0:narration']) {
      expect(at(step, { errorCode: 'PLAN_CONNECTION_EXPIRED' })).toEqual({
        key: 'errors.PLAN_CONNECTION_EXPIRED',
      });
    }
  });

  it('chooses the sentence of a scene step or the outline by its code', () => {
    for (const code of ['PROVIDER_AUTH_FAILED', 'RATE_LIMITED', 'MISSING_API_KEY']) {
      expect(at('scene:0:content', { errorCode: code })).toEqual({
        code,
        general: 'generation.sceneGenerateFailed',
      });
      expect(at('outline', { errorCode: code })).toEqual({
        code,
        general: 'generation.outlineGenerateFailed',
      });
    }
    expect(at('scene:2:actions', { errorCode: 'GENERATION_FAILED' })).toEqual({
      key: 'generation.sceneGenerateInvalidResponse',
    });
  });

  it('says the sentence of the host at every step, in the language it is given in', async () => {
    const i18n = createInstance();
    await i18n.init({
      lng: 'zh-CN',
      fallbackLng: 'zh-CN',
      resources: {
        'zh-CN': { translation: zhCN, hostErrors: { NO_BALANCE: 'zh: Your balance is too low.' } },
        'en-US': { translation: enUS },
      },
    });
    const errorCode = 'NO_BALANCE';
    for (const step of [
      'material-analysis',
      'research',
      'outline',
      'scene:0:content',
      'scene:2:narration',
    ]) {
      const text = at(step, { errorCode });
      expect(translateFailureText(text, i18n.t, errorCode)).toBe('zh: Your balance is too low.');
      const english = i18n.getFixedT('en-US');
      expect(translateFailureText(text, english, errorCode)).toBe(
        translateFailureText(at(step), english),
      );
    }
    const refused = new RunApiError(402, errorCode, 'raw', 'upload.generateFailed');
    expect(runErrorText(refused, i18n.t, 'x')).toBe('zh: Your balance is too low.');
    expect(runErrorText(refused, i18n.getFixedT('en-US'), 'x')).toBe(enUS.upload.generateFailed);
  });

  it('never says the message of a failure, whatever its code', async () => {
    const i18n = createInstance();
    await i18n.init({
      lng: 'zh-CN',
      resources: { 'zh-CN': { translation: zhCN } },
    });
    const raw = 'No credit left: https://host.example/billing';
    for (const errorCode of [undefined, 'QUOTA_EXHAUSTED', 'INTERNAL_ERROR', 'errors.X', 'a']) {
      expect(translateFailureText(at('outline', { errorCode, message: raw }), i18n.t)).toBe(
        zhCN.generation.outlineGenerateFailed,
      );
      const refused = new RunApiError(402, errorCode, raw, 'upload.generateFailed');
      expect(runErrorText(refused, i18n.t, 'x')).toBe(zhCN.upload.generateFailed);
    }
    expect(translateFailureText(at('outline', { errorCode: 'RATE_LIMITED' }), i18n.t)).toBe(
      zhCN.errors.RATE_LIMITED,
    );
    expect(runErrorText(new TypeError('Failed to fetch'), i18n.t, 'upload.generateFailed')).toBe(
      zhCN.upload.generateFailed,
    );
  });

  it('says the other steps as their own screens did', () => {
    expect(at('scene:0:narration')).toEqual({ key: 'generation.speechFailed' });
    // Such as an execution the host refused before any step.
    expect(at('', { errorCode: 'QUOTA_EXHAUSTED' })).toEqual({
      code: 'QUOTA_EXHAUSTED',
      general: 'upload.generateFailed',
    });
    expect(at('material-analysis')).toEqual({ key: 'generation.courseMaterialParseFailed' });
    // The search is not the model service the codes speak of, but a missing key is one.
    expect(at('research', { errorCode: 'PROVIDER_AUTH_FAILED' })).toEqual({
      key: 'generation.webSearchFailed',
    });
    expect(at('research', { errorCode: 'MISSING_API_KEY' })).toEqual({
      key: 'errors.MISSING_API_KEY',
    });
  });

  it('keeps the code of the failure the run paused at', () => {
    let view = viewFromSnapshot(snapshot({ state: 'generating', seq: 1 }));
    view = applyRunEvent(
      view,
      event(2, 'step_failed', {
        step: 'scene:0:content',
        message: 'x',
        errorCode: 'UPSTREAM_ERROR',
        statusCode: 502,
      }),
    );
    expect(view.error).toEqual({
      step: 'scene:0:content',
      message: 'x',
      errorCode: 'UPSTREAM_ERROR',
      statusCode: 502,
    });
  });

  it('recognizes narration steps and surfaces actionable narration guidance on pending cards', () => {
    expect(isNarrationFailureStep('scene:0:narration')).toBe(true);
    expect(isNarrationFailureStep('scene:12:narration')).toBe(true);
    expect(isNarrationFailureStep('scene:0:content')).toBe(false);
    expect(isNarrationFailureStep(null)).toBe(false);

    expect(
      pendingSceneFailureText(
        {
          step: 'scene:2:narration',
          errorCode: 'QWEN_VC_RECLONE_REQUIRED',
          outlineId: 'o3',
        },
        'o3',
      ),
    ).toEqual({ key: 'generation.qwenCloneNewGenerationHint' });
    expect(
      pendingSceneFailureText(
        {
          step: 'scene:2:narration',
          errorCode: 'PROVIDER_QUOTA_EXHAUSTED',
          outlineId: 'o3',
        },
        'o3',
      ),
    ).toEqual({ key: 'errors.PROVIDER_QUOTA_EXHAUSTED' });
    expect(
      pendingSceneFailureText(
        {
          step: 'scene:2:narration',
          errorCode: 'PROVIDER_ACTION_REQUIRED',
          message: 'Review your account usage.',
          outlineId: 'o3',
        },
        'o3',
      ),
    ).toEqual({ text: 'Review your account usage.' });
    expect(pendingSceneFailureText({ step: 'scene:2:narration', outlineId: 'o3' }, 'o3')).toEqual({
      key: 'generation.speechFailed',
    });
    expect(
      pendingSceneFailureText(
        { step: 'scene:2:narration', errorCode: 'QWEN_VC_RECLONE_REQUIRED', outlineId: 'o3' },
        'o2',
      ),
    ).toBeUndefined();
    expect(
      pendingSceneFailureText(
        { step: 'scene:2:actions', errorCode: 'RATE_LIMITED', outlineId: 'o3' },
        'o3',
      ),
    ).toEqual({ code: 'RATE_LIMITED', general: 'generation.sceneGenerateFailed' });
  });

  it('says a full asset pool the same at every step, before the step’s own sentence', () => {
    const full = { key: 'generation.storageFull' };
    // The step's own sentence is wrong here: the material was parsed, its images did not fit.
    expect(at('material-analysis', { errorCode: 'ASSET_QUOTA_EXCEEDED' })).toEqual(full);
    expect(at('scene:0:content', { errorCode: 'ASSET_QUOTA_EXCEEDED' })).toEqual(full);
    expect(at('scene:0:narration', { errorCode: 'ASSET_QUOTA_EXCEEDED' })).toEqual(full);
    expect(
      pendingSceneFailureText(
        { errorCode: 'ASSET_QUOTA_EXCEEDED', step: 'scene:0:narration', outlineId: 'o1' },
        'o1',
      ),
    ).toEqual(full);
    // The step's sentence is kept for every other code.
    expect(at('material-analysis', { errorCode: 'INTERNAL_ERROR' })).toEqual({
      key: 'generation.courseMaterialParseFailed',
    });
  });
});

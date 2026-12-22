import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { generationStepDeadlines, STEP_DEADLINES_MS } from '@/lib/server/generation/run/deadline';

const LLM = 'OPENMAIC_GENERATION_LLM_STEP_DEADLINE_MS';
const CONTENT = 'OPENMAIC_GENERATION_SCENE_CONTENT_DEADLINE_MS';

describe('generation step deadlines', () => {
  beforeEach(() => {
    vi.stubEnv(LLM, undefined);
    vi.stubEnv(CONTENT, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses the per-step defaults when unset or blank', () => {
    expect(generationStepDeadlines()).toEqual(STEP_DEADLINES_MS);
    expect(STEP_DEADLINES_MS).toMatchObject({
      sceneContent: 300_000,
      sceneActions: 180_000,
      narrationClip: 30_000,
    });
    vi.stubEnv(LLM, ' ');
    vi.stubEnv(CONTENT, '');
    expect(generationStepDeadlines()).toEqual(STEP_DEADLINES_MS);
  });

  it('replaces only LLM budgets, even when shorter than a default', () => {
    vi.stubEnv(LLM, ' 90000 ');
    expect(generationStepDeadlines()).toEqual({
      ...STEP_DEADLINES_MS,
      research: 90_000,
      outline: 90_000,
      agentProfiles: 90_000,
      sceneContent: 90_000,
      sceneActions: 90_000,
    });
  });

  it('keeps the content override independent and gives it precedence in either direction', () => {
    vi.stubEnv(CONTENT, '600000');
    expect(generationStepDeadlines()).toEqual({ ...STEP_DEADLINES_MS, sceneContent: 600_000 });
    for (const ms of [400_000, 900_000]) {
      vi.stubEnv(LLM, String(ms));
      expect(generationStepDeadlines()).toMatchObject({ sceneContent: 600_000, sceneActions: ms });
    }
  });

  it.each([LLM, CONTENT])(
    'rejects malformed or out-of-range %s even with the other set',
    (name) => {
      vi.stubEnv(LLM, '1');
      vi.stubEnv(CONTENT, '2147483647');
      expect(generationStepDeadlines()).toMatchObject({
        sceneActions: 1,
        sceneContent: 2_147_483_647,
      });
      for (const value of ['0', '-1', '1.5', '30s', '0x10', '1e3', 'Infinity', '2147483648']) {
        vi.stubEnv(name, value);
        expect(generationStepDeadlines).toThrow(name);
      }
    },
  );
});

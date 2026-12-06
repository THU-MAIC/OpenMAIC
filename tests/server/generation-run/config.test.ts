/** The scene-content step's budget is operator-configurable, with the 300 s default. */
import { afterEach, describe, expect, it } from 'vitest';

import { generationRunConfig } from '@/lib/server/generation/run/config';

const ENV_VAR = 'OPENMAIC_GENERATION_SCENE_CONTENT_DEADLINE_MS';

describe('generationRunConfig sceneContentDeadlineMs', () => {
  afterEach(() => {
    delete process.env[ENV_VAR];
  });

  it('defaults to 300_000 ms', () => {
    expect(generationRunConfig().sceneContentDeadlineMs).toBe(300_000);
  });

  it('reads the deadline from the environment', () => {
    process.env[ENV_VAR] = '600000';
    expect(generationRunConfig().sceneContentDeadlineMs).toBe(600_000);
  });

  it('rejects a non-positive value', () => {
    process.env[ENV_VAR] = '0';
    expect(() => generationRunConfig()).toThrow(ENV_VAR);
  });
});

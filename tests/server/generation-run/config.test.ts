/** The scene-content step's budget is operator-configurable, with the 300 s default. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { generationRunConfig } from '@/lib/server/generation/run/config';

const ENV_VAR = 'OPENMAIC_GENERATION_SCENE_CONTENT_DEADLINE_MS';

describe('generationRunConfig sceneContentDeadlineMs', () => {
  // A caller may already export the variable (e.g. via the documented
  // override); the default case must still see the default, and the
  // caller's value must survive the suite.
  const originalValue = process.env[ENV_VAR];

  beforeEach(() => {
    delete process.env[ENV_VAR];
  });

  afterEach(() => {
    if (originalValue === undefined) {
      delete process.env[ENV_VAR];
    } else {
      process.env[ENV_VAR] = originalValue;
    }
  });

  it('defaults to 300_000 ms', () => {
    expect(generationRunConfig().sceneContentDeadlineMs).toBe(300_000);
    expect(generationRunConfig().codingProjectDeadlineMs).toBe(600_000);
  });

  it('reads the deadline from the environment', () => {
    process.env[ENV_VAR] = '420000';
    expect(generationRunConfig().sceneContentDeadlineMs).toBe(420_000);
    expect(generationRunConfig().codingProjectDeadlineMs).toBe(420_000);
  });

  it('rejects a non-positive value', () => {
    process.env[ENV_VAR] = '0';
    expect(() => generationRunConfig()).toThrow(ENV_VAR);
  });
});

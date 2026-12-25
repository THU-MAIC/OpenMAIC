import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FIRST_SCENE_MAX_RETRIES,
  SCENE_MAX_RETRIES,
  withRouteRetry,
} from '@/lib/server/generation/run/retry';
import { generateSceneContent } from '@/lib/server/generation/steps/scene-content';
import type { SceneOutline } from '@/lib/types/generation';
import { fakeModel, testLogger } from '@/tests/server/generation-steps/helpers';

// The real scene-content step and the real route retry the generation run
// wraps it in, with a scripted model. Only the model call is replaced.
const mocks = vi.hoisted(() => ({ callLLM: vi.fn() }));
vi.mock('@/lib/ai/llm', () => ({ callLLM: mocks.callLLM }));

const outline: SceneOutline = {
  id: 'o1',
  order: 1,
  type: 'slide',
  title: 'Harmonic motion',
  description: 'Formulas for simple harmonic motion',
  keyPoints: ['period'],
};

/** A slide response whose formula has `latexSource` as its JSON source, verbatim. */
const slide = (latexSource: string) =>
  `{"elements":[{"id":"f","type":"latex","left":100,"top":100,"width":300,"height":100,"latex":"${latexSource}"}]}`;

async function runScene(responses: string[], maxRetries: number) {
  let calls = 0;
  mocks.callLLM.mockImplementation(async () => ({
    text: slide(responses[Math.min(calls++, responses.length - 1)]!),
  }));
  const retries: string[] = [];
  try {
    const result = await withRouteRetry(
      () =>
        generateSceneContent(
          { model: fakeModel(), outline },
          { log: testLogger(), resolveVisionImages: async (images) => [...images] },
        ),
      {
        label: 'scene-content',
        maxRetries,
        refusalStatus: 500,
        sleep: async () => {},
        onRetry: (event) => {
          retries.push(event.cause);
        },
      },
    );
    const latex = (result.content as { elements: Array<{ latex?: string }> }).elements[0]?.latex;
    return { calls, retries, latex, error: undefined };
  } catch (error) {
    return { calls, retries, latex: undefined, error };
  }
}

describe('scene content LaTeX validation under the run retry', () => {
  beforeEach(() => mocks.callLLM.mockReset());

  it('regenerates after a single-backslash formula and keeps the corrected one', async () => {
    const result = await runScene(
      [String.raw`\frac{1}{2}`, String.raw`\\frac{1}{2}`],
      FIRST_SCENE_MAX_RETRIES,
    );
    expect(result.calls).toBe(2);
    expect(result.retries).toHaveLength(1);
    expect(result.latex).toBe('\\frac{1}{2}');
  });

  it.each([
    ['first scene', FIRST_SCENE_MAX_RETRIES],
    ['later scene', SCENE_MAX_RETRIES],
  ])(
    'accepts a line break before a variable on the %s without retrying',
    async (_name, maxRetries) => {
      const result = await runScene([String.raw`a +\nb`], maxRetries);
      expect(result.error).toBeUndefined();
      expect(result.calls).toBe(1);
      expect(result.retries).toEqual([]);
      expect(result.latex).toBe('a +\nb');
    },
  );

  it('accepts a correctly escaped formula without retrying', async () => {
    const result = await runScene(
      [String.raw`T = 2\\pi\\sqrt{\\frac{m}{k}} \\times \\rho`],
      FIRST_SCENE_MAX_RETRIES,
    );
    expect(result.calls).toBe(1);
    expect(result.retries).toEqual([]);
    expect(result.latex).toBe('T = 2\\pi\\sqrt{\\frac{m}{k}} \\times \\rho');
  });

  it('gives up after the retry budget when every response is malformed', async () => {
    const result = await runScene([String.raw`\times`], FIRST_SCENE_MAX_RETRIES);
    expect(result.error).toBeDefined();
    expect(result.calls).toBe(FIRST_SCENE_MAX_RETRIES + 1);
  });
});

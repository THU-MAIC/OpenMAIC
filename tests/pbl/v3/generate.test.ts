import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildCompleteScene,
  generateSceneActions,
  generateSceneContent,
  type AICallFn,
} from '@openmaic/generation';
import { createLogger } from '@/lib/logger';
import { validateAppScene } from '@/lib/document-store/validators';
import { generateSceneContent as classic } from '@/lib/server/generation/steps/scene-content';
import { buildGenerationTools } from '@/lib/server/agent-runtime/generation-tools';
import { codingProjectGenerator } from '@/lib/server/pbl-v3/generation/generate';
import { validateProjectPackage } from '@/lib/server/pbl-v3/project-package';
import { withRouteRetry } from '@/lib/server/generation/run/retry';
import type { SceneOutline } from '@/lib/types/generation';
import { pythonDraft } from './author-fixture';

const mocks = vi.hoisted(() => ({
  available: vi.fn(),
  verify: vi.fn(),
  install: vi.fn(),
  model: vi.fn(),
}));
vi.mock('@/lib/server/pbl-v3/generation/verify', () => ({
  runnableProjectsAvailable: mocks.available,
  verifyProject: mocks.verify,
  ProjectVerificationUnavailable: class extends Error {},
}));
vi.mock('@/lib/server/pbl-v3/project-resolver', () => ({
  installGeneratedProjectPackage: mocks.install,
}));
vi.mock('@/lib/ai/llm', () => ({ callLLM: mocks.model }));

const outline: SceneOutline = {
  id: 'activity',
  order: 3,
  type: 'pbl',
  title: 'Build a staircase estimator',
  description: 'Implement the block count and display the total.',
  keyPoints: ['Series'],
  pblConfig: { projectTopic: 'Stairs', projectDescription: 'Count blocks', targetSkills: ['Sums'] },
};
const design = JSON.stringify({
  mode: 'coding',
  profile: 'python3',
  outcome: 'Estimate materials',
  learnerTask: 'Compute a sum',
  preview: 'Enter steps and display total blocks',
  acceptance: ['Six steps require 21 blocks.', 'Zero needs no blocks.'],
  cases: pythonDraft().cases,
});
const generator = codingProjectGenerator('owner', {}, 'English');
const draft = JSON.stringify(pythonDraft());

beforeEach(() => {
  vi.resetAllMocks();
  mocks.available.mockResolvedValue(true);
  mocks.install.mockImplementation(async (_, input) => {
    const {
      bundle: { entry },
    } = validateProjectPackage(input);
    return {
      id: entry.id,
      version: entry.version,
      assetId: 'ast_estimator',
      checksum: entry.checksum,
    };
  });
});

describe('runnable project generation', () => {
  it('keeps later-page context, verifies before installation and persists only a reference', async () => {
    mocks.model.mockResolvedValueOnce({ text: design }).mockResolvedValueOnce({ text: draft });
    const { content } = await classic(
      {
        ownerId: 'teacher',
        outline: { ...outline, pblConfig: { ...outline.pblConfig!, recommendedMode: 'coding' } },
        projectContext: {
          course: 'Arithmetic',
          pages: ['Sequences', 'Sums', outline.title],
          request: 'Use the masonry handout',
          materials: 'Each row adds one block',
        },
        model: { model: {}, modelInfo: {}, modelString: 'test', serverManaged: true } as never,
      },
      { log: createLogger('test'), resolveVisionImages: async () => [] },
    );
    expect(mocks.model.mock.calls[0][0].prompt).toContain('Use the masonry handout');
    expect(mocks.model.mock.calls[0][0].prompt).toContain('Each row adds one block');
    expect(mocks.model.mock.calls[1][0].prompt).toContain('Enter steps and display total blocks');
    expect(mocks.verify).toHaveBeenCalledWith(
      expect.objectContaining({ reference: pythonDraft().reference }),
      'teacher',
      undefined,
    );
    expect(mocks.verify.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.install.mock.invocationCallOrder[0]!,
    );
    expect(mocks.install).toHaveBeenCalledWith('teacher', expect.anything());
    expect(mocks.install.mock.calls[0][1].files['docs/brief.md']).toContain(
      'Enter steps and display total blocks',
    );
    expect(JSON.stringify(mocks.install.mock.calls[0])).not.toContain(
      pythonDraft().reference['blocks.py'],
    );
    const actions = await generateSceneActions(outline, content, vi.fn());
    expect(actions).toEqual([]);
    const scene = buildCompleteScene(outline, content, actions, 'course')!;
    expect(scene.content).toEqual({
      type: 'pbl',
      projectV3: expect.objectContaining({ assetId: 'ast_estimator' }),
    });
    expect(validateAppScene(scene)).toEqual({ valid: true });
  });

  it('shares the verified route with the workbench and never overwrites a changed target', async () => {
    const store = {
      loadDocument: vi.fn().mockResolvedValue({ stage: { name: 'Sums' }, scenes: [] }),
      putScene: vi.fn(),
    };
    const aiCall = vi
      .fn()
      .mockResolvedValueOnce(design)
      .mockResolvedValueOnce(draft)
      .mockResolvedValueOnce(design)
      .mockResolvedValueOnce(draft);
    const generate = buildGenerationTools({
      store: store as never,
      ownerId: 'author',
      aiCall,
      onCheckpoint: vi.fn(),
      stageAccess: async () => ({ kind: 'owned' }),
    }).find((item) => item.name === 'generate_scene')!;
    const page = {
      stageId: 'course',
      type: 'pbl',
      title: outline.title,
      order: 3,
      brief: outline.description,
      materialFacts: ['Three blocks in row three'],
      projectMode: 'coding',
    } as never;
    await generate.execute('first', page);
    expect(aiCall.mock.calls[0][1]).toContain('Three blocks in row three');
    expect(store.putScene).toHaveBeenCalledWith(
      'course',
      expect.objectContaining({
        content: expect.objectContaining({ projectV3: expect.anything() }),
      }),
    );
    mocks.verify.mockImplementationOnce(async () => {
      store.loadDocument.mockResolvedValue({
        stage: { name: 'Sums' },
        scenes: [{ order: 3, title: 'Changed' }],
      });
    });
    expect(await generate.execute('late', page)).toMatchObject({
      isError: true,
      details: { error: 'project-page-changed' },
    });
    expect(store.putScene).toHaveBeenCalledTimes(1);
  });

  it('rechecks the final intent and keeps practice and role play on the existing path', async () => {
    const ai = vi.fn().mockResolvedValue('{"mode":"practice"}');
    expect(await generator(outline, ai)).toBeNull();
    const coding = vi.fn();
    for (const config of [
      { projectMode: 'practice' as const },
      { recommendedMode: 'practice' as const, projectMode: 'coding' as const },
      { scenarioRoleplay: true },
    ]) {
      await generateSceneContent(
        { ...outline, pblConfig: { ...outline.pblConfig!, ...config } },
        vi.fn().mockRejectedValue(new Error('legacy planner')),
        { generateCodingProject: coding },
      ).catch(() => null);
    }
    expect(coding).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it('never silently downgrades an accepted coding recommendation', async () => {
    const ai = vi.fn().mockResolvedValue('{"mode":"practice"}');
    await expect(
      generator(
        { ...outline, pblConfig: { ...outline.pblConfig!, recommendedMode: 'coding' } },
        ai,
      ),
    ).rejects.toThrow(/testable/);
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it('distinguishes missing capabilities from a failed commitment', async () => {
    mocks.available.mockResolvedValue(false);
    const call = vi.fn();
    expect(await generator(outline, call)).toBeNull();
    await expect(
      generator(
        { ...outline, pblConfig: { ...outline.pblConfig!, recommendedMode: 'coding' } },
        call,
      ),
    ).rejects.toThrow(/configured sandbox/);
    await expect(
      generator({ ...outline, pblConfig: { ...outline.pblConfig!, projectMode: 'coding' } }, call),
    ).rejects.toThrow(/configured sandbox/);
    expect(call).not.toHaveBeenCalled();
  });

  it('repairs one rejected draft and rechecks before installing', async () => {
    const ai = vi.fn<AICallFn>().mockResolvedValueOnce(design).mockResolvedValue(draft);
    mocks.verify.mockRejectedValueOnce(new Error('UI result missing'));
    await generator(outline, ai);
    expect(ai.mock.calls[2][1]).toContain('UI result missing');
    expect(mocks.verify).toHaveBeenCalledTimes(2);
    expect(mocks.install).toHaveBeenCalledTimes(1);
  });

  it('does not retry the entire scene or downgrade after exhausting the one repair', async () => {
    mocks.verify.mockRejectedValue(new Error('wrong output'));
    const ai = vi.fn<AICallFn>().mockResolvedValueOnce(design).mockResolvedValue(draft);
    await expect(
      withRouteRetry(() => generator(outline, ai), {
        maxRetries: 5,
        label: 'coding',
        refusalStatus: 500,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/did not pass verification/);
    expect(ai).toHaveBeenCalledTimes(3);
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it('does not install a cancelled verification', async () => {
    const abort = new AbortController();
    mocks.verify.mockImplementationOnce(async () => abort.abort());
    const ai = vi.fn().mockResolvedValueOnce(design).mockResolvedValueOnce(draft);
    await expect(
      codingProjectGenerator('owner', {}, 'English', abort.signal)(outline, ai),
    ).rejects.toThrow();
    expect(mocks.install).not.toHaveBeenCalled();
  });
});

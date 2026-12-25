import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  generateSceneContent,
  generatePBLV2ProjectSingleCall,
  type AICallFn,
} from '@openmaic/generation';
import { pblPlannerInput, validPBLResponse } from './scene-fixtures.js';

describe('re-seated PBL single-call planner', () => {
  it('hydrates and normalizes a project from a canned AICallFn response', async () => {
    const aiCall: AICallFn = vi.fn(async () => validPBLResponse());
    const project = await generatePBLV2ProjectSingleCall(pblPlannerInput(), aiCall);

    expect(project).toMatchObject({
      title: 'CSV Data Analyzer project',
      status: 'active',
      uiPhase: 'hero',
      language: 'en-US',
    });
    expect(project.roles[0]).toMatchObject({ type: 'instructor', name: 'CSV Analysis Coach' });
    expect(project.roles[0].id).toMatch(/^role_/);
    expect(project.milestones[0].status).toBe('active');
    expect(project.milestones[0].microtasks[0].status).toBe('in_progress');
    expect(project.threads[0].agentId).toBe(project.roles[0].id);
    expect(aiCall).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['{"milestones":[{"microtasks":[]}},{}]}', 'Invalid JSON syntax'],
    ['[{"projectInfo":{}}]', 'response was not a JSON object'],
    ['{"milestones":[],"private":"hidden",}', 'Invalid JSON syntax'],
  ])('reports the original error before field validation for %s', async (response, reason) => {
    const aiCall = vi
      .fn<AICallFn>()
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(validPBLResponse());
    const onFailure = vi.fn();
    const content = await generateSceneContent(pblPlannerInput().outline, aiCall, { onFailure });
    expect(content).toHaveProperty('projectV2.title', 'CSV Data Analyzer project');
    expect(aiCall).toHaveBeenCalledTimes(2);
    const retry = aiCall.mock.calls[1][1];
    expect(retry).toContain(reason);
    expect(retry).not.toContain('projectInfo.title is empty');
    expect(retry).not.toContain('hidden');
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('rejects misplaced milestones on both attempts without returning a partial project', async () => {
    const valid = JSON.parse(validPBLResponse());
    const malformed = JSON.stringify(valid).replace(/\]\}$/, '},{}]}');
    const aiCall = vi.fn<AICallFn>().mockResolvedValue(malformed);
    const onFailure = vi.fn();
    await expect(
      generateSceneContent(pblPlannerInput().outline, aiCall, { onFailure }),
    ).rejects.toMatchObject({
      name: 'PBLGenerationError',
      cause: { message: expect.stringContaining('Invalid JSON syntax') },
    });
    expect(aiCall).toHaveBeenCalledTimes(2);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith({ code: 'invalid-model-output' });
  });

  it('does not classify an interrupted correction as invalid output', async () => {
    const abort = new DOMException('Cancelled', 'AbortError');
    const aiCall = vi.fn<AICallFn>().mockResolvedValueOnce('{').mockRejectedValueOnce(abort);
    const onFailure = vi.fn();
    await expect(
      generateSceneContent(pblPlannerInput().outline, aiCall, { onFailure }),
    ).rejects.toMatchObject({ cause: abort });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('retries once with concrete validation gaps', async () => {
    const invalid = JSON.stringify({ projectInfo: {}, instructorRole: {}, milestones: [] });
    const aiCall = vi
      .fn<AICallFn>()
      .mockResolvedValueOnce(invalid)
      .mockResolvedValueOnce(validPBLResponse());

    const project = await generatePBLV2ProjectSingleCall(pblPlannerInput(), aiCall);
    expect(project.title).toBe('CSV Data Analyzer project');
    expect(aiCall).toHaveBeenCalledTimes(2);
    expect(aiCall.mock.calls[1][1]).toContain('Your previous output had these problems:');
  });
});

describe('PBL planner re-seat proof', () => {
  it('keeps the app compatibility barrel on the package function', async () => {
    const input = pblPlannerInput();
    const response = validPBLResponse();
    const appBarrel = readFileSync(
      new URL('../../../../lib/pbl/v2/agents/planner-single-call.ts', import.meta.url),
      'utf8',
    );
    expect(appBarrel).toContain(
      "export { generatePBLV2ProjectSingleCall } from '@openmaic/generation';",
    );
    await expect(
      generatePBLV2ProjectSingleCall(input, async () => response),
    ).resolves.toMatchObject({
      title: 'CSV Data Analyzer project',
      status: 'active',
    });
  });
});

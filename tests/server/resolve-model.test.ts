import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveModel, resolveModelFromRequest } from '@/lib/server/resolve-model';
import { InvalidOwnerCredentialError } from '@/lib/server/identity/resolve';
import {
  lookupStage,
  lookupFromLayers,
  requestWorkspaceId,
  SlotDisabledError,
  SlotUnassignedError,
} from '@/lib/server/model-config/runtime';
import { SlotRequirementError } from '@/lib/server/model-config/llm';

vi.mock('@/lib/server/model-config/runtime', async (original) => ({
  ...(await original<typeof import('@/lib/server/model-config/runtime')>()),
  lookupStage: vi.fn(),
  requestWorkspaceId: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());
const stage = 'scene-content:slide';
const req = new NextRequest('https://app.test/');
function configure(
  provider: { preset: string; apiKey?: string; baseUrl?: string; proxy?: string },
  model = 'sample',
) {
  const resolution = lookupFromLayers('llm', {
    deployment: null,
    workspace: {
      source: 'workspace',
      config: { providers: { p: provider }, slots: { llm: 'p:' + model } },
    },
  });
  vi.mocked(lookupStage).mockResolvedValue(resolution);
  return resolution;
}

it('keeps slot metadata and defaults the workspace to null', async () => {
  const resolution = configure({ preset: 'openai', apiKey: 'sample', baseUrl: 'https://8.8.8.8' });
  const result = await resolveModel({ stage });
  expect(lookupStage).toHaveBeenCalledWith(stage, null);
  expect(result.resolution).toBe(resolution);
  expect(result.serverManaged).toBe(true);
});
it('enforces tool requirements on the selected workspace', async () => {
  configure({ preset: 'atlascloud', apiKey: 'sample' }, 'qwen/qwen3.5-flash');
  await expect(
    resolveModel({ stage: 'maic-agent-driver', workspaceId: 'ws', requireToolCalling: true }),
  ).rejects.toBeInstanceOf(SlotRequirementError);
  expect(lookupStage).toHaveBeenCalledWith('maic-agent-driver', 'ws');
});
it('distinguishes disabled and unassigned slots', async () => {
  vi.mocked(lookupStage)
    .mockResolvedValueOnce(
      lookupFromLayers('llm', {
        deployment: { source: 'deployment', config: { slots: { llm: null } } },
        workspace: null,
      }),
    )
    .mockResolvedValueOnce({ status: 'unassigned', slot: 'llm' });
  await expect(resolveModel({ stage })).rejects.toBeInstanceOf(SlotDisabledError);
  await expect(resolveModel({ stage })).rejects.toBeInstanceOf(SlotUnassignedError);
});
it.each([
  [{ preset: 'openai', apiKey: 'sample', proxy: 'https://8.8.8.8' }, 'MODEL_CONFIG_INVALID'],
  [{ preset: 'bedrock' }, 'MODEL_CONFIG_INVALID'],
  [{ preset: 'openai', apiKey: 'sample', baseUrl: 'https://8.8.8.8?x' }, 'INVALID_URL'],
  [{ preset: 'openai', baseUrl: 'https://8.8.8.8' }, 'MISSING_API_KEY'],
] as const)('refuses invalid workspace configuration %#', async (provider, code) => {
  configure(provider);
  await expect(resolveModel({ stage, workspaceId: 'ws' })).rejects.toMatchObject({ code });
});
it.each(['active', null])('uses only the authenticated workspace %s', async (workspace) => {
  vi.mocked(requestWorkspaceId).mockResolvedValue(workspace);
  configure({ preset: 'openai', apiKey: 'sample', baseUrl: 'https://8.8.8.8' });
  await resolveModelFromRequest(req, stage);
  expect(requestWorkspaceId).toHaveBeenCalledWith(req);
  expect(lookupStage).toHaveBeenCalledWith(stage, workspace);
});
it('stops before resolving defaults when authentication fails', async () => {
  const failure = new InvalidOwnerCredentialError();
  vi.mocked(requestWorkspaceId).mockRejectedValue(failure);
  await expect(resolveModelFromRequest(req, stage)).rejects.toBe(failure);
  expect(lookupStage).not.toHaveBeenCalled();
});

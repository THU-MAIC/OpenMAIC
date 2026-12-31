import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Wiring guard: every PBL v2 *runtime* route must forward its MODEL_ROUTES
 * stage into model resolution, so operators can pin the shared runtime model
 * through `pbl-v2-runtime` or override a specific endpoint via
 * `pbl-v2-runtime:<endpoint>`.
 */
const mocks = vi.hoisted(() => ({
  resolveModelFromRequest: vi.fn(),
}));

vi.mock('@/lib/server/resolve-model', () => ({
  resolveModelFromRequest: mocks.resolveModelFromRequest,
}));
vi.mock('@/lib/pbl/v2/api/sse', () => ({
  createSSEResponse: vi.fn(() => new Response('ok')),
}));
vi.mock('@/lib/pbl/v2/api/locale', () => ({
  applyRequestLocaleToProject: vi.fn(),
}));
vi.mock('@/lib/pbl/v2/agents/instructor', () => ({
  runInstructorTurn: vi.fn(),
}));
vi.mock('@/lib/pbl/v2/agents/simulator', () => ({
  runSimulatorTurn: vi.fn(),
}));
vi.mock('@/lib/pbl/v2/agents/evaluator', () => ({
  runTaskEvaluation: vi.fn(),
  runMilestoneEvaluation: vi.fn(),
  runFinalEvaluation: vi.fn(),
}));
vi.mock('@/lib/pbl/v2/operations/runtime/quiz-snapshot', () => ({
  applyQuizSignalsToProject: vi.fn(() => ({ updated: false, tierChanged: false })),
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

function makeRequest(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/pbl/v2', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as Request;
}

describe('PBL v2 runtime routes forward MODEL_ROUTES stages', () => {
  beforeEach(() => {
    mocks.resolveModelFromRequest.mockReset();
    mocks.resolveModelFromRequest.mockResolvedValue({
      model: {},
      thinkingConfig: undefined,
      modelInfo: null,
      resolution: { registryId: 'openai' },
    });
  });

  it('instructor route forwards its runtime stage', async () => {
    const { POST } = await import('@/runtime/routes/pbl-instructor');
    await POST(makeRequest({ project: { id: 'p' }, userMessage: 'hi' }));
    expect(mocks.resolveModelFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      'pbl-v2-runtime:instructor',
    );
  });

  it('evaluate route forwards its runtime stage', async () => {
    const { POST } = await import('@/runtime/routes/pbl-evaluate');
    await POST(makeRequest({ project: { id: 'p' }, kind: 'final' }));
    expect(mocks.resolveModelFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      'pbl-v2-runtime:evaluate',
    );
  });

  it('open-task route forwards its runtime stage', async () => {
    const { POST } = await import('@/runtime/routes/pbl-open-task');
    await POST(makeRequest({ project: { id: 'p' }, phase: 'greeting' }));
    expect(mocks.resolveModelFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      'pbl-v2-runtime:open-task',
    );
  });

  it('simulator route forwards its runtime stage', async () => {
    const { POST } = await import('@/runtime/routes/pbl-simulator');
    await POST(makeRequest({ project: { id: 'p' }, userMessage: 'hi' }));
    expect(mocks.resolveModelFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      'pbl-v2-runtime:simulator',
    );
  });
});

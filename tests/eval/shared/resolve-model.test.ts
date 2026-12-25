import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

describe('resolveEvalModel', () => {
  const ORIG_ENV = process.env;

  beforeEach(() => {
    process.env = { ...ORIG_ENV };
    vi.resetModules();
    vi.doMock('@/lib/server/model-config/llm', () => ({ languageModelFor: vi.fn() }));
  });

  afterEach(() => {
    process.env = ORIG_ENV;
    vi.restoreAllMocks();
  });

  it('throws a helpful error when env var is unset and no fallback is given', async () => {
    delete process.env.EVAL_FOO_MODEL;
    vi.doMock('@/lib/server/model-config/runtime', () => ({
      savedProviderTarget: vi.fn(),
    }));
    const { resolveEvalModel } = await import('@/eval/shared/resolve-model');
    await expect(resolveEvalModel('EVAL_FOO_MODEL')).rejects.toThrow(/EVAL_FOO_MODEL/);
  });

  it('uses the env var when set', async () => {
    process.env.EVAL_FOO_MODEL = 'openai:gpt-4.1';
    const savedProviderTarget = vi.fn().mockResolvedValue({ model: 'resolved', modelInfo: {} });
    vi.doMock('@/lib/server/model-config/runtime', () => ({ savedProviderTarget }));
    const { resolveEvalModel } = await import('@/eval/shared/resolve-model');
    await resolveEvalModel('EVAL_FOO_MODEL');
    expect(savedProviderTarget).toHaveBeenCalledWith('openai:gpt-4.1', 'chat', null);
  });

  it('uses the explicit fallback when env var is unset', async () => {
    delete process.env.EVAL_FOO_MODEL;
    const savedProviderTarget = vi.fn().mockResolvedValue({ model: 'resolved', modelInfo: {} });
    vi.doMock('@/lib/server/model-config/runtime', () => ({ savedProviderTarget }));
    const { resolveEvalModel } = await import('@/eval/shared/resolve-model');
    await resolveEvalModel('EVAL_FOO_MODEL', 'google:gemini-2.5-flash');
    expect(savedProviderTarget).toHaveBeenCalledWith('google:gemini-2.5-flash', 'chat', null);
  });

  it('env var takes precedence over fallback', async () => {
    process.env.EVAL_FOO_MODEL = 'anthropic:claude-haiku-4-5';
    const savedProviderTarget = vi.fn().mockResolvedValue({ model: 'resolved', modelInfo: {} });
    vi.doMock('@/lib/server/model-config/runtime', () => ({ savedProviderTarget }));
    const { resolveEvalModel } = await import('@/eval/shared/resolve-model');
    await resolveEvalModel('EVAL_FOO_MODEL', 'google:gemini-2.5-flash');
    expect(savedProviderTarget).toHaveBeenCalledWith('anthropic:claude-haiku-4-5', 'chat', null);
  });
});

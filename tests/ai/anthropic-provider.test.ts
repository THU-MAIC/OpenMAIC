import { describe, expect, it } from 'vitest';

import { getProvider } from '@/lib/ai/providers';

describe('Anthropic provider defaults', () => {
  it('lists the current Claude models first with current token windows', () => {
    const models = getProvider('anthropic')?.models ?? [];

    expect(models.slice(0, 3)).toMatchObject([
      {
        id: 'claude-opus-5-6',
        name: 'Claude Opus 5.6',
        contextWindow: 1000000,
        outputWindow: 128000,
      },
      {
        id: 'claude-sonnet-5-6',
        name: 'Claude Sonnet 5.6',
        contextWindow: 1000000,
        outputWindow: 128000,
      },
      {
        id: 'claude-haiku-5-5',
        name: 'Claude Haiku 5.5',
        contextWindow: 1000000,
        outputWindow: 128000,
      },
    ]);
    for (const model of models.slice(0, 3)) {
      expect(model.capabilities).toMatchObject({
        streaming: true,
        tools: true,
        vision: true,
      });
    }
    expect(models[3]).toMatchObject({
      id: 'claude-fable-5-2',
      capabilities: {
        thinking: { toggleable: false, budgetAdjustable: false, defaultEnabled: true },
      },
    });
  });
});

import { z } from 'zod';
import type { ModelInfo, ProviderConfig } from '@/lib/types/provider';

// Exact API IDs only. A new variant (including one with an innocuous name)
// needs a capability review before it can enter the classroom catalogue.
const models: ModelInfo[] = [
  {
    id: 'openai-gpt-4o-mini-2024-07-18',
    name: 'GPT-4o Mini',
    contextWindow: 128000,
    outputWindow: 16384,
    capabilities: { streaming: true, tools: true, vision: false },
  },
  {
    id: 'gemini-3-5-flash-lite',
    name: 'Gemini 3.5 Flash-Lite',
    contextWindow: 1048576,
    outputWindow: 65536,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  {
    id: 'openai-gpt-54-mini',
    name: 'GPT-5.4 Mini',
    contextWindow: 400000,
    outputWindow: 128000,
    capabilities: { streaming: true, tools: true, vision: true },
  },
];

const chatModel = z.object({
  type: z.literal('text'),
  operations: z.array(z.string()).refine((values) => values.includes('chat')),
  input_modalities: z.array(z.string()).refine((values) => values.includes('text')),
  output_modalities: z.tuple([z.literal('text')]),
  capabilities: z.object({
    streaming: z.literal(true),
    tools: z.literal(true),
    vision: z.boolean().optional(),
  }),
  simulated: z.literal(false).optional(),
});

export const unbound: ProviderConfig = {
  id: 'unbound',
  name: 'Unbound AI',
  type: 'openai',
  defaultBaseUrl: 'https://api.useunbound.ai/v1',
  requiresApiKey: true,
  icon: '/logos/unbound.svg',
  models,
  curatedCatalogue: {
    accepts(row) {
      const model = models.find((entry) => entry.id === row.id);
      if (!model || /spicy/i.test(JSON.stringify(row))) return false;
      const parsed = chatModel.safeParse(row);
      if (!parsed.success) return false;
      return (
        !model.capabilities?.vision ||
        (parsed.data.input_modalities.includes('image') &&
          parsed.data.capabilities.vision !== false)
      );
    },
  },
};

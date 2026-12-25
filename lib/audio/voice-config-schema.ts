import { Type } from 'typebox';
import { z } from 'zod';

import { text } from '@/lib/utils/typebox';

/** A portable voice binding contains identifiers only. Hosts resolve their own provider settings. */
export const voiceBindingSchema = Type.Object(
  {
    providerId: text({ min: 1, max: 64 }),
    modelId: Type.Optional(text({ min: 1, max: 128 })),
    voiceId: text({ min: 1, max: 256 }),
  },
  { additionalProperties: false },
);

/** The same shape for the project schema of `lib/pbl`, which still composes zod schemas. */
export const voiceConfigSchema = z
  .object({
    providerId: z.string().min(1).max(64),
    modelId: z.string().min(1).max(128).optional(),
    voiceId: z.string().min(1).max(256),
  })
  .strict();

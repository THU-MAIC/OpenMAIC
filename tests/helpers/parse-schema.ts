import type { z } from 'zod';

/** What a schema makes of a value: the parsed data, or each problem as `path: message`. */
export function parsed(schema: z.ZodType, value: unknown): unknown {
  const result = schema.safeParse(value);
  return result.success
    ? result.data
    : result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
}

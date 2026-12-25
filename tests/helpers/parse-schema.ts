import type { TSchema } from 'typebox';
import type { z } from 'zod';

import { parseSchema } from '@/lib/utils/typebox';

/** What a schema makes of a value: the parsed data, or each problem as `path: message`. */
export function parsed(schema: TSchema | z.ZodType, value: unknown): unknown {
  if ('safeParse' in schema) {
    const result = (schema as z.ZodType).safeParse(value);
    return result.success
      ? result.data
      : result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
  }
  const result = parseSchema(schema as TSchema, value);
  return result.success
    ? result.data
    : result.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
}

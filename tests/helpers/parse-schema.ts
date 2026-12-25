import type { TSchema } from 'typebox';

import { parseSchema } from '@/lib/utils/typebox';

/** What a schema makes of a value: the parsed data, or each problem as `path: message`. */
export function parsed(schema: TSchema, value: unknown): unknown {
  const result = parseSchema(schema, value);
  return result.success
    ? result.data
    : result.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
}

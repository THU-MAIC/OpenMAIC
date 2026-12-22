import { PROVIDER_MIGRATION_URL } from '@/lib/config/provider-migration';
import { apiError } from '@/lib/server/api-response';

export function hasRequestField(value: unknown): boolean {
  return value != null && (typeof value !== 'string' || value.trim() !== '');
}

export function retiredProviderFieldsResponse(
  source: unknown,
  names: readonly string[],
): Response | undefined {
  if (!source || typeof source !== 'object') return;
  const present = names.filter((name) =>
    source instanceof FormData
      ? source.getAll(name).some(hasRequestField)
      : Object.hasOwn(source, name) && hasRequestField((source as Record<string, unknown>)[name]),
  );
  if (!present.length) return;
  return apiError(
    'INVALID_REQUEST',
    400,
    `Remove deprecated provider fields: ${present.join(', ')}. Configure providers and slots in OpenMAIC instead. Migration: ${PROVIDER_MIGRATION_URL}`,
  );
}

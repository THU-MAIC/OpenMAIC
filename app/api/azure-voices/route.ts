import { PROVIDER_MIGRATION_URL } from '@/lib/config/provider-migration';
import { apiError } from '@/lib/server/api-response';

export async function POST() {
  return apiError(
    'INVALID_REQUEST',
    400,
    `POST /api/azure-voices is retired. Use the built-in Azure voice list or set voices on the provider in openmaic.yml. Migration: ${PROVIDER_MIGRATION_URL}`,
  );
}

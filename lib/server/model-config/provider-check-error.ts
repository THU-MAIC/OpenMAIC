import { withoutConnections, type CallConnection } from '@/lib/server/connection-text';
import type { ErrorCode, HostErrorCode } from '@/runtime/contract/schema/error-codes';

/** Why a provider could not be used, with the code and status a client gets. */
export class ProviderCheckError extends Error {
  constructor(
    readonly code: ErrorCode | HostErrorCode,
    readonly status: number,
    message: string,
    /** Set by a provider's adapter, for a failure the user can act on. */
    readonly action: { readonly reason?: string; readonly messageKey?: string } = {},
  ) {
    super(message);
    this.name = 'ProviderCheckError';
  }
}

export const missing = (message: string) =>
  new ProviderCheckError('MISSING_REQUIRED_FIELD', 400, message);

/** The key alone: an address is no secret of the settings, and helps to find what is wrong. */
export const withoutKeys = (text: string, { apiKey, credentials }: CallConnection) =>
  withoutConnections(text, [{ apiKey, credentials }]);

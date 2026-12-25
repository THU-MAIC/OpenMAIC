import { ProviderQuotaExhaustedError } from '@/lib/server/provider-quota';

/**
 * A search the provider refused, in the two forms the shared failure
 * classification reads: an exhausted quota or balance, or the HTTP status.
 *
 * An adapter whose provider has codes of its own translates them here: a rate
 * limit is `status` 429, whatever the response was, and a used up plan or
 * balance is `quotaExhausted`. Nothing after it reads a provider's code or text.
 */
export function searchRefusal(
  provider: string,
  status: number,
  message: string,
  quotaExhausted = false,
): Error {
  return quotaExhausted || status === 402
    ? new ProviderQuotaExhaustedError(provider, message)
    : Object.assign(new Error(message), { statusCode: status });
}

/**
 * A provider failure the user can act on: sign in again, review the account's
 * usage, choose a model the account offers. The adapter writes a fixed message
 * for it, never the upstream's text (which can echo the request), and attaches
 * this error as the `cause` of the error it throws, as with
 * {@link ProviderQuotaExhaustedError}. Routes, generation runs and the
 * classroom show that message, or its translation, instead of a generic
 * notice (`providerActionRequired` in `llm-error-response.ts` finds it through
 * SDK and step wrappers); whether the same model is worth retrying stays the
 * thrown error's own `isRetryable`.
 *
 * @see ProviderQuotaExhaustedError, which a usage-limit failure carries as this
 * error's own `cause`.
 */
export class ProviderActionRequiredError extends Error {
  /** The status a route answers with. */
  readonly statusCode: number;
  /** A stable code the client can react to, such as `reauth-required`. */
  readonly reason?: string;
  /** The message's translation key; the message is its English text. */
  readonly messageKey?: string;

  constructor(
    message: string,
    details: { statusCode: number; reason?: string; messageKey?: string },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ProviderActionRequiredError';
    this.statusCode = details.statusCode;
    if (details.reason) this.reason = details.reason;
    if (details.messageKey) this.messageKey = details.messageKey;
  }
}

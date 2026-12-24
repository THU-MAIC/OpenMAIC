import type { PurchaseRefusal } from '@/lib/plan-accounts/purchase';

/** The provider would not sell, or did not answer. */
export class PurchaseError extends Error {
  constructor(
    readonly reason: PurchaseRefusal,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PurchaseError';
  }
}

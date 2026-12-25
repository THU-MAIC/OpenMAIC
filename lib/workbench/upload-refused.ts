import { RuntimeApiError } from '@/runtime/contract/generated/sdk';

/**
 * The upload was refused before it began, and not for a reason of the server's
 * own: the host did not allow it. Told by its code (`lib/i18n/error-text.ts`);
 * the message is in the console.
 */
export class UploadRefusedError extends RuntimeApiError {}

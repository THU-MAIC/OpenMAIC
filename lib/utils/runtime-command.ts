/**
 * How the browser sends a command of the Runtime contract. Each call is one
 * intent of the user and has a key of its own. When the answer is lost the
 * command is sent once more with the same key, so it is applied once.
 */
import { RuntimeApiError, type CommandReceipt } from '@/runtime/contract/generated/sdk';
import { newCommandId } from '@/lib/utils/command-id';

/** The pause before a command without an answer is sent again, once. */
const RESEND_AFTER_MS = 500;

export const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

/**
 * Ends a request that would hold up what waits for it, also while its answer is
 * read. As `HttpDocumentStore` bounds its requests: 30 seconds, and more for a
 * large body on a slow link.
 */
export function requestDeadline(body: object = {}): AbortSignal {
  const uploadMs = (byteLength(JSON.stringify(body)) / (100 * 1024)) * 1_000;
  const deadline = new AbortController();
  setTimeout(() => deadline.abort(), Math.min(30_000 + uploadMs, 10 * 60_000));
  return deadline.signal;
}

/** Whether the command may have been applied without this client hearing of it. */
export function isAnswerLost(error: unknown): boolean {
  if (!(error instanceof RuntimeApiError)) return true;
  // From the web server or a proxy in front of it, which got no answer either.
  return error.code === 'RUNTIME_UNAVAILABLE' || error.status === 502 || error.status === 504;
}

export async function sendCommand(
  kind: string,
  send: (idempotencyKey: string) => Promise<CommandReceipt>,
  key: string = newCommandId(kind),
): Promise<CommandReceipt> {
  try {
    return await send(key);
  } catch (error) {
    if (!isAnswerLost(error)) throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, RESEND_AFTER_MS));
  return send(key);
}

import {
  hideConnections,
  withoutConnections,
  type CallConnection,
} from '@/lib/server/connection-text';
import { runFailureCode } from '@/lib/server/generation/run/failure-code';
import type { SSEErrorEvent } from './sse';

/**
 * The `error` event of a failed model call: the code that says why, or
 * `fallbackCode`. `cause` stays on the server: the agent that yields the event
 * does not know what the model was reached by, `createSSEResponse` does.
 */
export function modelFailureEvent(error: unknown, fallbackCode: string): SSEErrorEvent {
  return { ...toldEvent(error, fallbackCode, []), cause: error };
}

/** The event as the browser gets it. */
export function sentFailureEvent(
  { cause, ...event }: SSEErrorEvent,
  connections: readonly CallConnection[],
): SSEErrorEvent {
  return cause === undefined
    ? { ...event, message: withoutConnections(event.message, connections) }
    : toldEvent(cause, event.code, connections);
}

function toldEvent(
  error: unknown,
  fallbackCode: string,
  connections: readonly CallConnection[],
): SSEErrorEvent {
  const told = hideConnections(error, connections);
  const { errorCode } = runFailureCode(told);
  return {
    type: 'error',
    code: errorCode === 'INTERNAL_ERROR' ? fallbackCode : errorCode,
    message: told instanceof Error ? told.message : String(told),
  };
}

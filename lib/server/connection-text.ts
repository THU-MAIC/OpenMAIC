/**
 * Leaves the key and address a call was made with out of an error's text, so
 * that it can be stored with the failed work and shown under "Technical
 * details". The values are the ones this very call used, compared as they are:
 * nothing is guessed from the look of the text.
 */

import { registryDefaultBaseUrl } from '@/lib/config/provider-presets';
import { isAccountPlanAddress } from '@/lib/config/token-plan-presets';
import type { SlotCapability } from '@/lib/config/model-slots';
import type { SlotResolvedModel } from '@/lib/server/model-config/llm';
import { upstreamHttpStatus } from '@/lib/server/llm-error-response';

/** What a call used to reach its service; a resolved slot has this shape. */
export interface CallConnection {
  apiKey?: string;
  /** Multi-part credentials. */
  credentials?: Record<string, string>;
  baseUrl?: string;
  proxy?: string;
}

/** A connection with the address it goes to when it names none: the provider's own. */
export function addressed(
  capability: SlotCapability,
  providerId: string,
  connection: CallConnection,
): CallConnection {
  const baseUrl = connection.baseUrl ?? registryDefaultBaseUrl(capability, providerId);
  return { ...connection, baseUrl };
}

/** What a call with this model may reach: the slot's model, and the fallback a retry goes to. */
export function connectionsOf({
  resolution,
}: Pick<SlotResolvedModel, 'resolution'>): CallConnection[] {
  return [resolution, resolution.fallback].flatMap((target) =>
    target ? [addressed('chat', target.registryId, target)] : [],
  );
}

/** Shorter values are parts of ordinary words, and no service's key. */
const MIN_LENGTH = 4;

function addressForms(address: string): string[] {
  const url = URL.canParse(address) ? new URL(address) : undefined;
  return [
    address,
    address.replace(/\/+$/, ''),
    ...(url ? [url.href, url.origin, url.host, url.hostname, url.username, url.password] : []),
  ];
}

/** `value` as it is and as it appears inside a URL. */
function written(value: string): string[] {
  const encoded = encodeURIComponent(value);
  return [value, encoded, encoded.replace(/%../g, (code) => code.toLowerCase()), encodeURI(value)];
}

export function withoutConnections(text: string, connections: readonly CallConnection[]): string {
  const replacements = new Map<string, string>();
  const replace = (values: (string | undefined)[], placeholder: string) => {
    for (const form of values.flatMap((value) => (value ? written(value) : []))) {
      if (form.length >= MIN_LENGTH) replacements.set(form, placeholder);
    }
  };
  for (const { apiKey, credentials, baseUrl, proxy } of connections) {
    for (const address of [baseUrl, proxy])
      if (address) replace(addressForms(address), '[address]');
    replace([apiKey, ...Object.values(credentials ?? {})], '[key]');
  }
  // The longest first: an address holds its host, a key may hold another.
  return [...replacements]
    .sort(([a], [b]) => b.length - a.length)
    .reduce((result, [value, placeholder]) => result.replaceAll(value, placeholder), text);
}

/** The addresses a failed socket names itself (`connect ECONNREFUSED 10.0.0.5:8080`). */
function socketAddresses(error: unknown): CallConnection[] {
  const found: CallConnection[] = [];
  for (const link of chain(error)) {
    const { address } = link as { address?: unknown };
    if (typeof address === 'string') found.push({ baseUrl: address });
  }
  return found;
}

const expiredPlans = new WeakSet<Error>();

/** `error` and what it was made from, the outermost first. */
function* chain(error: unknown): Generator<Error & { lastError?: unknown }> {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    yield error;
    error = (error as { lastError?: unknown }).lastError ?? error.cause;
  }
}

/**
 * Whether the call failed because the account of a token plan is no longer
 * connected: its service refused the credential, which the user never typed.
 */
export function isPlanConnectionExpired(error: unknown): boolean {
  return [...chain(error)].some((link) => expiredPlans.has(link));
}

/** Remember a refusal by a plan's service; a retry may have gone to another one. */
function markExpiredPlan(error: Error, connections: readonly CallConnection[]): void {
  if (upstreamHttpStatus(error) !== 401) return;
  const called = [...chain(error)]
    .map((link) => (link as { url?: unknown }).url)
    .find((url) => typeof url === 'string');
  const reached = called
    ? connections.filter(({ baseUrl }) => baseUrl && String(called).startsWith(baseUrl))
    : connections;
  if (reached.length && reached.every(({ baseUrl }) => isAccountPlanAddress(baseUrl)))
    expiredPlans.add(error);
}

/** `error` with neither the keys nor the addresses of `connections` in its text. */
export function hideConnections<T>(error: T, connections: readonly CallConnection[]): T {
  if (typeof error === 'string') return withoutConnections(error, connections) as T;
  if (error instanceof Error) {
    markExpiredPlan(error, connections);
    const message = withoutConnections(error.message, [...connections, ...socketAddresses(error)]);
    if (message !== error.message) error.message = message;
  }
  return error;
}

/** Run a call to `connections`; what it throws has neither their keys nor their addresses in its message. */
export async function hidingConnections<T>(
  connections: readonly CallConnection[],
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw hideConnections(error, connections);
  }
}

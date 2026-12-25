/**
 * Leaves the key and address a call was made with out of an error's text, so
 * that it can be stored with the failed work and shown under "Technical
 * details". The values are the ones this very call used, compared as they are:
 * nothing is guessed from the look of the text.
 */

/** What a call used to reach its service; a resolved slot has this shape. */
export interface CallConnection {
  apiKey?: string;
  /** Multi-part credentials. */
  credentials?: Record<string, string>;
  baseUrl?: string;
  proxy?: string;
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
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    const { address } = error as { address?: unknown };
    if (typeof address === 'string') found.push({ baseUrl: address });
    error = (error as { lastError?: unknown }).lastError ?? error.cause;
  }
  return found;
}

/** Run a call to `connections`; what it throws has neither their keys nor their addresses in its message. */
export async function hidingConnections<T>(
  connections: readonly CallConnection[],
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof Error) {
      const message = withoutConnections(error.message, [
        ...connections,
        ...socketAddresses(error),
      ]);
      if (message !== error.message) error.message = message;
    }
    throw error;
  }
}

/**
 * Where the web server reaches the Runtime, and the service key it calls it
 * with.
 *
 * - `OPENMAIC_RUNTIME_MODE=external`: `OPENMAIC_RUNTIME_URL` and
 *   `OPENMAIC_RUNTIME_SERVICE_KEY`, checked at startup.
 * - Otherwise the Runtime this process started itself
 *   (`runtime/embedded.ts`), which announces its address and key here.
 *
 * Every request goes over HTTP in both modes.
 */
import { readServiceKey, SERVICE_KEY_ENV } from '@/runtime/server/service-key';

export const RUNTIME_URL_ENV = 'OPENMAIC_RUNTIME_URL';

export interface RuntimeEndpoint {
  readonly url: string;
  readonly serviceKey: string;
}

type Env = Readonly<Record<string, string | undefined>>;

export function isRuntimeExternal(env: Env = process.env): boolean {
  return env.OPENMAIC_RUNTIME_MODE?.trim() === 'external';
}

/** The configured Runtime of external mode. Throws, saying what to set, when it is incomplete. */
export function readExternalEndpoint(env: Env = process.env): RuntimeEndpoint {
  const url = env[RUNTIME_URL_ENV]?.trim();
  const serviceKey = readServiceKey(env);
  const missing = [...(url ? [] : [RUNTIME_URL_ENV]), ...(serviceKey ? [] : [SERVICE_KEY_ENV])];
  if (!url || !serviceKey) {
    throw new Error(
      `OPENMAIC_RUNTIME_MODE=external needs ${missing.join(' and ')}. Give \`pnpm runtime\` a ` +
        `fixed OPENMAIC_RUNTIME_PORT, set ${RUNTIME_URL_ENV} to its address (for example ` +
        `http://127.0.0.1:4000), and set the same ${SERVICE_KEY_ENV} on both ` +
        '(for example from `openssl rand -base64 48`).',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${RUNTIME_URL_ENV} is not a URL. Set it to one like http://127.0.0.1:4000.`);
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      `${RUNTIME_URL_ENV} must be an http or https address without credentials, query or fragment.`,
    );
  }
  return { url: parsed.href.replace(/\/+$/, ''), serviceKey };
}

// On globalThis: Next evaluates this module once for the instrumentation hook
// and again for the route bundles, and both must see the one Runtime.
const EMBEDDED_KEY = Symbol.for('openmaic.runtime.embedded-endpoint');
const state = globalThis as typeof globalThis & { [EMBEDDED_KEY]?: RuntimeEndpoint };

/** Transitional: the Runtime in this process (`runtime/embedded.ts`). */
export function setEmbeddedEndpoint(endpoint: RuntimeEndpoint | undefined): void {
  state[EMBEDDED_KEY] = endpoint;
}

export function embeddedEndpoint(): RuntimeEndpoint | undefined {
  return state[EMBEDDED_KEY];
}

let listening: string | undefined;

/** The Runtime this process is, whatever it is configured to call (`runtime/start.ts`). */
export function setListeningRuntime(url: string | undefined): void {
  listening = url;
}

/** Where the Runtime listens that this process is or calls. */
export function localRuntimeUrl(): string | undefined {
  return listening ?? runtimeEndpoint()?.url;
}

/** Undefined when the Runtime of this process is not (or no longer) there. */
export function runtimeEndpoint(): RuntimeEndpoint | undefined {
  return isRuntimeExternal() ? readExternalEndpoint() : embeddedEndpoint();
}

/**
 * Where the web server reaches the Runtime, and the service key it calls it
 * with. The launcher sets both (`launcher/start.mjs`), or the operator who runs
 * the Runtime separately. Checked at startup.
 */
import { readServiceKey, SERVICE_KEY_ENV } from '@/runtime/server/service-key';

export const RUNTIME_URL_ENV = 'OPENMAIC_RUNTIME_URL';

/** The service key, on a browser's request the web server passes on. */
export const WEB_KEY_HEADER = 'x-openmaic-web-server-key';
/** The `Host` that request named. */
export const WEB_HOST_HEADER = 'x-openmaic-web-host';

export interface RuntimeEndpoint {
  readonly url: string;
  readonly serviceKey: string;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Throws, saying what to set, when it is incomplete. */
export function runtimeEndpoint(env: Env = process.env): RuntimeEndpoint {
  const url = env[RUNTIME_URL_ENV]?.trim();
  const serviceKey = readServiceKey(env);
  if (!url || !serviceKey) {
    const missing = [...(url ? [] : [RUNTIME_URL_ENV]), ...(serviceKey ? [] : [SERVICE_KEY_ENV])];
    throw new Error(
      `The web server needs ${missing.join(' and ')}. \`pnpm dev\`, \`pnpm start\` and the Docker ` +
        'image start a Runtime next to it and set both. To run the Runtime separately, give ' +
        `\`pnpm runtime\` a fixed OPENMAIC_RUNTIME_PORT, set ${RUNTIME_URL_ENV} to its address ` +
        `(for example http://127.0.0.1:4000), and set the same ${SERVICE_KEY_ENV} on both ` +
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

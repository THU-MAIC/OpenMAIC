/**
 * What the web server in front of a private Runtime sends on: a browser's
 * request that has passed the gate there (`lib/server/web-front.ts`), with the
 * service key. The listener answers it as `./gateway.ts` answers a browser's
 * own, and every other request as before.
 */
import type { IncomingMessage } from 'node:http';

import { WEB_HOST_HEADER, WEB_KEY_HEADER } from '@/lib/server/runtime-forward/endpoint';

import { credentialMatches } from './credentials';
import type { ListenerFactory } from './http';
import { stripHeader } from './node-web';

/** Whether the web server sent it. No route or host hook sees how it said so. */
function takeForwarded(req: IncomingMessage, serviceKey: string): boolean {
  const { [WEB_KEY_HEADER]: key, [WEB_HOST_HEADER]: host } = req.headers;
  if (key === undefined) return false;
  stripHeader(req, WEB_KEY_HEADER);
  stripHeader(req, WEB_HOST_HEADER);
  if (typeof key !== 'string' || !credentialMatches(key, serviceKey)) return false;
  // The address the browser asked for, not the one the web server has for this process.
  if (typeof host === 'string') req.headers.host = host;
  return true;
}

export function withWebServerEntry(
  serviceKey: string,
  browsers: ListenerFactory,
  others: ListenerFactory,
): ListenerFactory {
  return (streams, stopping) => {
    const forwarded = browsers(streams, stopping);
    const direct = others(streams, stopping);
    return (req, res) => (takeForwarded(req, serviceKey) ? forwarded : direct)(req, res);
  };
}

/**
 * Transitional: the Runtime inside the web server's process, so that a
 * deployment of one process keeps working while the web app moves to the
 * Runtime contract. To be deleted before v1.8.0, together with its call in
 * `instrumentation.ts` and `setEmbeddedEndpoint`; the web app then always
 * connects to a Runtime of its own process.
 *
 * It is the same HTTP listener `pnpm runtime` serves, on a free loopback port.
 * The background workers are the web server's (`lib/server/instrumentation-node.ts`).
 */
import { embeddedEndpoint, setEmbeddedEndpoint } from '@/lib/server/runtime-forward/endpoint';
import { CONNECTION_FILE_ENV } from '@/runtime/server/config';
import { generateLocalToken } from '@/runtime/server/credentials';
import { serviceKeyIdentity } from '@/runtime/server/service-key';

import { startRuntime, type RuntimeHandle } from './start';

/** Undefined when this process already has one. */
export async function startEmbeddedRuntime(): Promise<RuntimeHandle | undefined> {
  // `next dev` may run the instrumentation hook again in the same process.
  if (embeddedEndpoint()) return undefined;
  // Held in memory only; nobody but this process needs it.
  const serviceKey = generateLocalToken();
  const runtime = await startRuntime({
    workers: false,
    // The web pages work without the file.
    localClients: 'optional',
    identity: serviceKeyIdentity(serviceKey),
    // The host, port and service key settings are `pnpm runtime`'s.
    env: { [CONNECTION_FILE_ENV]: process.env[CONNECTION_FILE_ENV] },
  });
  setEmbeddedEndpoint({ url: runtime.url, serviceKey });
  return runtime;
}

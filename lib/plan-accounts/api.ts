/** The plan operations of the Runtime contract, as the settings pages call them. */
import { createRuntimeClient } from '@/runtime/contract/generated/sdk';

/** No token: the web server resolves the owner from the page's own identity. */
export const plansRuntime = createRuntimeClient({
  baseUrl: '/api',
  fetch: (url, init) => fetch(url, { ...init, credentials: 'include', cache: 'no-store' }),
});

/**
 * What the settings ask the server about a configured provider, by its id: the
 * server uses the stored key and endpoint, and no key leaves the browser.
 */
import {
  createRuntimeClient,
  type CheckProviderBody,
  type ProviderModels,
} from '@/runtime/contract/generated/sdk';

import type { PlanQuota } from './plan-status';

// No token: the web server resolves the owner from the page's own identity.
const runtime = createRuntimeClient({
  baseUrl: '/api',
  fetch: (input, init) => fetch(input, init),
});

export const testProvider = (id: string, body: CheckProviderBody) =>
  runtime.checkProvider({ id, body });

/** The language models a provider of the workspace has; a refusal is the SDK's `RuntimeApiError`. */
export const listProviderModels = (id: string): Promise<ProviderModels> =>
  runtime.listProviderModels({ id });

/** What is left of the plan behind a provider; `unavailable` also when nobody answers. */
export const readProviderQuota = (id: string): Promise<PlanQuota> =>
  runtime.getProviderQuota({ id }).catch(() => ({ status: 'unavailable' }) as const);

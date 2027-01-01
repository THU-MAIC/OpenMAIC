/** The check of a provider is a service call of the page, and a refusal of the host is its answer. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { serviceCallRefusal } from '@/lib/server/service-calls/refusal';
import { resetServiceCallsForTests } from '@/lib/server/service-calls/registry';
import { withServiceCaller } from '@/lib/server/service-calls/scope';
import { callModelSettings } from '@/tests/helpers/model-settings-handlers';

import { REFUSAL, registerHost } from './_service';

vi.mock('@/lib/server/identity/retirement', () => ({ isOwnerKnownRetired: async () => false }));

beforeEach(() => {
  resetServiceCallsForTests();
  setDeploymentConfigForTests({
    layer: {
      source: 'deployment',
      config: {
        providers: {
          llm: { preset: 'openrouter', apiKey: 'server-key', models: ['test-model'] },
          image: { preset: 'seedream', apiKey: 'server-key', models: ['test-model'] },
          video: { preset: 'seedance', apiKey: 'server-key', models: ['test-model'] },
          document: { preset: 'mineru-cloud', apiKey: 'server-key' },
        },
      },
    },
  } as never);
});
afterEach(() => resetServiceCallsForTests());

describe('the check of a provider', () => {
  it.each([
    ['llm', 'chat', 'llm', 'verify-model'],
    ['image', 'image', 'image', 'connection-test'],
    ['video', 'video', 'video', 'connection-test'],
    ['document', 'document', 'document', 'connection-test'],
  ])('of %s tells the host and passes its refusal on', async (id, capability, kind, purpose) => {
    const calls = registerHost(async () => REFUSAL);
    const error = await withServiceCaller({ ownerId: 'owner' }, () =>
      callModelSettings('checkProvider', {
        id,
        body: { capability, ...(capability === 'document' ? {} : { model: 'test-model' }) },
        // An owner that this very request created has the deployment's providers only.
        assurance: 'minted',
        headers: { 'x-tenant': 'north' },
      }),
    ).catch((caught: unknown) => caught);

    expect(calls).toEqual([expect.objectContaining({ kind, purpose, ownerId: 'owner' })]);
    expect(calls[0].headers?.get('x-tenant')).toBe('north');
    expect(serviceCallRefusal(error)).toMatchObject({ code: REFUSAL.code, status: REFUSAL.status });
  });
});

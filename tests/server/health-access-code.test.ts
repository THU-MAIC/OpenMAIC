import { afterEach, describe, expect, it, vi } from 'vitest';

import { startPublicGateway, throughGate } from '../helpers/web-server';

/** The deployment's slots behind the capabilities these tests expect. */
async function configureSlots(slots: Record<string, unknown>) {
  (await import('@/lib/server/model-config/runtime')).setDeploymentConfigForTests({
    layer: {
      source: 'deployment',
      config: {
        providers: {
          tv: { preset: 'tavily', apiKey: 'k' },
          mm: { preset: 'minimax-tts', apiKey: 'k' },
        },
        slots,
      } as never,
    },
    legacy: false,
    notices: [],
  });
}

afterEach(() => vi.unstubAllEnvs());

describe('health access-code configuration', () => {
  it.each([undefined, '', 'health-route-test-secret', ' '])(
    'reports runtime configuration without exposing ACCESS_CODE=%j',
    async (code) => {
      vi.stubEnv('ACCESS_CODE', code);
      await configureSlots({ tts: 'mm', image: null });

      // Health remains available to deployment probes without an access cookie.
      const gate = await throughGate(new Request('http://localhost/api/health'));
      expect(gate.status).toBe(200);

      const gateway = await startPublicGateway();
      const response = await gateway.send(new Request('http://localhost/api/health'));
      const body = await response.json();
      await gateway.close();

      expect(response.status).toBe(200);
      expect(body).toEqual({
        success: true,
        status: 'ok',
        version: expect.any(String),
        accessCodeConfigured: Boolean(code),
        capabilities: {
          webSearch: false,
          imageGeneration: false,
          videoGeneration: false,
          tts: true,
        },
        generation: { parallelSceneConcurrency: 0 },
      });
      expect(JSON.stringify(body)).not.toContain('health-route-test-secret');

      // The new diagnostic must not change the local-first default or gate.
      const api = await throughGate(new Request('http://localhost/api/foo'));
      expect(api.status).toBe(code ? 401 : 200);
    },
  );
});

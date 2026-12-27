import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { proxyFetch } = vi.hoisted(() => ({ proxyFetch: vi.fn() }));
vi.mock('@/lib/server/proxy-fetch', () => ({ proxyFetch }));
import { getRenderServiceCapability } from '@/lib/server/render-service';

beforeEach(() => {
  vi.stubEnv('RENDER_SERVICE_URL', 'http://render-service:9000/');
  proxyFetch.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

function ownerBound(response: Response): Response {
  response.headers.set('x-openmaic-render-owner-bound', '1');
  return response;
}

describe('video export capability', () => {
  it.each([undefined, 'true', true])(
    'requires explicit hosted library support from health (%s)',
    async (interactiveRuntimeHostedLibraries) => {
      proxyFetch.mockResolvedValue(
        ownerBound(
          Response.json({
            sourceVersion: 1,
            interactiveRuntimeCheck: true,
            interactiveRuntimeHostedLibraries,
          }),
        ),
      );
      const capability = await getRenderServiceCapability();
      expect(capability.interactiveRuntimeCheck).toBe(true);
      expect(capability.interactiveRuntimeHostedLibraries).toBe(
        interactiveRuntimeHostedLibraries === true ? true : undefined,
      );
    },
  );

  it('asks the health route of the service', async () => {
    proxyFetch.mockResolvedValue(ownerBound(Response.json({ sourceVersion: 1, ok: true })));
    expect(await getRenderServiceCapability()).toMatchObject({ enabled: true });
    expect(proxyFetch).toHaveBeenCalledWith('http://render-service:9000/health', {
      method: 'GET',
      signal: expect.any(AbortSignal),
    });
  });

  it.each([{ ok: true }, { accepting: 'false' }, null])(
    'disables an older service without the owner-binding marker: %j',
    async (body) => {
      proxyFetch.mockResolvedValue(Response.json(body));
      expect(await getRenderServiceCapability()).toEqual({ enabled: false });
    },
  );

  it('offers videos when the service reads the source of this version', async () => {
    proxyFetch.mockResolvedValue(ownerBound(Response.json({ sourceVersion: 1 })));
    expect((await getRenderServiceCapability()).video).toBe(true);
  });

  it.each([
    ['no version', () => Response.json({})],
    ['another version', () => Response.json({ sourceVersion: 2 })],
    ['no report', () => new Response('OK')],
  ])('keeps the previews of a service with %s, without videos', async (_name, health) => {
    proxyFetch.mockResolvedValue(ownerBound(health()));
    const capability = await getRenderServiceCapability();
    expect(capability.enabled).toBe(true);
    expect(capability.video).toBeFalsy();
  });

  it('does not probe an unconfigured service', async () => {
    vi.stubEnv('RENDER_SERVICE_URL', '');
    expect(await getRenderServiceCapability()).toEqual({ enabled: false });
    expect(proxyFetch).not.toHaveBeenCalled();
  });

  it('disables an unhealthy service', async () => {
    proxyFetch.mockResolvedValue(new Response('', { status: 503 }));
    expect(await getRenderServiceCapability()).toEqual({ enabled: false });
  });

  it('disables an unreachable service with the existing three-second deadline', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    proxyFetch.mockRejectedValue(new Error('unreachable'));
    expect(await getRenderServiceCapability()).toEqual({ enabled: false });
    expect(timeout).toHaveBeenCalledWith(3000);
    timeout.mockRestore();
  });
});

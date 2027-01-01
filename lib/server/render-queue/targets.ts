import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import { createLogger } from '@/lib/logger';
import { getRenderServiceCapability, getRenderServiceUrl } from '@/lib/server/render-service';

const log = createLogger('RenderQueueTargets');

/** Only an unset discovery URL permits dispatch through the ordinary service. */
async function replicas(): Promise<string[] | undefined> {
  const raw = process.env.RENDER_SERVICE_PODS_URL?.trim();
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    ) {
      throw new Error('Expected an HTTP(S) base URL');
    }
    const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true });
    const targets = addresses.map(({ address }) => {
      url.hostname = isIP(address) === 6 ? `[${address}]` : address;
      return url.href.replace(/\/+$/, '');
    });
    return [...new Set(targets)].sort();
  } catch {
    log.warn('Could not resolve RENDER_SERVICE_PODS_URL; leaving exports queued');
    return [];
  }
}

async function accepts(target: string) {
  const capability = await getRenderServiceCapability(target);
  return capability.video && capability.accepting !== false;
}

/** Rotate even when one replica can buffer several jobs. Probe in parallel so
 * an unreachable address costs at most one health timeout per scan. */
export async function acceptingTarget(lastTarget?: string): Promise<string | null> {
  const targets = await replicas();
  if (!targets) {
    const target = getRenderServiceUrl();
    return target && (await accepts(target)) ? target : null;
  }
  const start = lastTarget ? targets.indexOf(lastTarget) + 1 : 0;
  const ordered = [...targets.slice(start), ...targets.slice(0, start)];
  const available = await Promise.all(ordered.map(accepts));
  return ordered.find((_, index) => available[index]) ?? null;
}

/** After a failed cancel, keep retrying unless discovery positively lists
 * other replicas and no longer lists this address. */
export async function isDepartedTarget(target: string): Promise<boolean> {
  const targets = await replicas();
  if (!targets?.length) return false;
  const { hostname } = new URL(target);
  return (
    !!isIP(hostname.replace(/^\[|\]$/g, '')) &&
    targets.every((url) => new URL(url).hostname !== hostname)
  );
}

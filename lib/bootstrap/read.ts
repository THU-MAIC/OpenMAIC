import type { Bootstrap } from './types';

declare global {
  interface Window {
    __OPENMAIC_BOOTSTRAP__?: Bootstrap;
  }
}

const RETRY_MS = 1_000;

/**
 * The page the Runtime served has it. One from Vite's development server asks
 * for it, and waits for a Runtime that is still starting.
 */
export async function readBootstrap(): Promise<Bootstrap> {
  if (window.__OPENMAIC_BOOTSTRAP__) return window.__OPENMAIC_BOOTSTRAP__;
  for (;;) {
    try {
      const response = await fetch('/api/bootstrap', { cache: 'no-store' });
      const bootstrap = response.ok ? ((await response.json()) as Bootstrap | null) : null;
      if (bootstrap) return bootstrap;
      console.warn(`[bootstrap] The Runtime answered ${response.status}; asking again.`);
    } catch (error) {
      console.warn('[bootstrap] The Runtime does not answer yet; asking again.', error);
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

/**
 * Unit-test environment bootstrap.
 *
 * The suite runs hermetic by default: `.env.local` is NOT loaded.
 *
 * It used to be loaded unconditionally ("so API keys are available"), which made
 * every test see whatever the developer happened to have configured locally.
 * That cannot make a test pass — CI has no `.env.local` at all, so any test that
 * needed it would already be red there — it can only invent failures that exist
 * on one machine and nowhere else.
 *
 * To opt back in — a smoke test that needs a real endpoint, or reproducing
 * something against live credentials — set TEST_LOAD_LOCAL_ENV=1:
 *
 *   TEST_LOAD_LOCAL_ENV=1 npx vitest run <suite>
 *
 * Variables exported in the shell are untouched either way — this only governs
 * whether the file is read.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { beforeEach, vi } from 'vitest';

if (process.env.TEST_LOAD_LOCAL_ENV === '1') {
  const envPath = resolve(__dirname, '..', '.env.local');
  try {
    const content = readFileSync(envPath, 'utf-8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx < 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      if (!process.env[key]) {
        process.env[key] = value;
      }
    }
  } catch {
    // .env.local not found, skip
  }
}

// PGlite runs initdb in WASM, sometimes inside each test, sometimes in a hook.
// Keep the real module and give only files importing it time for a cold start.
vi.mock('@electric-sql/pglite', (importOriginal) => {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
  return importOriginal();
});

// `server-only` throws whenever it is imported outside a React Server
// Components build, which is how Next keeps server modules out of client
// bundles. Tests load those modules as the server does, so the marker is inert.
vi.mock('server-only', () => ({}));

// The deployment's model configuration is loaded once per process and kept on
// globalThis (lib/server/model-config/runtime.ts), which vi.resetModules does
// not clear. Each test starts without it, so it is read from that test's env.
beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('openmaic.model-config.deployment')];
});

// The web server does not start without a Runtime to call. Suites that boot it test
// other things; the ones that need the Runtime start it (tests/helpers/web-runtime.ts).
process.env.OPENMAIC_RUNTIME_URL = 'http://127.0.0.1:9';
process.env.OPENMAIC_RUNTIME_SERVICE_KEY = 'k'.repeat(48);

/**
 * Suites fake the product's event streams by stubbing the global `EventSource`.
 * While one is stubbed, a stream the product opens lands on the fake; otherwise
 * the real class runs, on whatever `fetch` the suite provides.
 */
vi.mock('@/lib/utils/fetch-event-source', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/utils/fetch-event-source')>();
  return {
    ...actual,
    FetchEventSource: new Proxy(actual.FetchEventSource, {
      construct(target, args: [string], newTarget) {
        const stub = (globalThis as { EventSource?: new (url: string) => object }).EventSource;
        return stub ? new stub(...args) : Reflect.construct(target, args, newTarget);
      },
    }),
  };
});

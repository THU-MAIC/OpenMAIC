import {
  assertServer,
  boundMethod,
  unknownKey,
  unknownKeyMessage,
} from '@/lib/server/host-hook-registration';

import type { ServiceCallHooks } from './types';

/**
 * The process-wide service call hook, registered the way the generation run
 * hooks are (`lib/server/generation-run-hooks/registry.ts`): once per process,
 * at startup, sealed by the first read, and kept on `globalThis` because Next
 * can evaluate this module more than once in one process.
 */
interface RegistryState {
  hooks?: ServiceCallHooks;
  inUse?: boolean;
}

const REGISTRY_KEY = Symbol.for('openmaic.service-calls.registry');
const globalState = globalThis as typeof globalThis & { [REGISTRY_KEY]?: RegistryState };
function registry(): RegistryState {
  return (globalState[REGISTRY_KEY] ??= {});
}

const HOOK_KEYS = ['name', 'fetch'];

/**
 * Register the hook around every request to a paid service. Server-only and
 * single-shot: call it once per process from `validateBootConfiguration()`
 * (`lib/server/instrumentation-node.ts`). Throws, failing the boot, when called
 * twice, after the first request, or with anything but {@link ServiceCallHooks}.
 */
export function configureServiceCalls(hooks: ServiceCallHooks): void {
  assertServer('configureServiceCalls');
  const state = registry();
  if (state.hooks) {
    throw new Error(
      `Service calls are already configured (${state.hooks.name}); ` +
        'configureServiceCalls may be called once per process.',
    );
  }
  if (state.inUse) {
    throw new Error(
      'configureServiceCalls was called after a service was called. Call it at startup, ' +
        'before the server serves a request.',
    );
  }
  if (!hooks || typeof hooks !== 'object') {
    throw new Error('configureServiceCalls expects an object');
  }
  const { name } = hooks;
  if (typeof name !== 'string' || !name) {
    throw new Error('configureServiceCalls expects a non-empty name');
  }
  const unknown = unknownKey(hooks, HOOK_KEYS);
  if (unknown !== undefined) {
    throw new Error(`configureServiceCalls ${unknownKeyMessage(unknown, HOOK_KEYS, 'hook')}`);
  }
  const fetch = boundMethod<ServiceCallHooks['fetch']>(hooks, hooks.fetch);
  if (!fetch) throw new Error('configureServiceCalls expects fetch to be a function');
  state.hooks = Object.freeze({ name, fetch });
}

/** The registered hook, if any. Reading it seals the registration. */
export function getServiceCallHooks(): ServiceCallHooks | undefined {
  const state = registry();
  state.inUse = true;
  return state.hooks;
}

export function resetServiceCallsForTests(): void {
  delete globalState[REGISTRY_KEY];
}

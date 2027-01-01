/**
 * What a request to a service belongs to, carried from where it is known to
 * where the request is sent: whom it is for (set once per request of a page,
 * request of the Runtime and background execution) and what it is (set by the
 * one function that calls each kind of service).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import { serviceCallRefusal, type ServiceCallRefusedError } from './refusal';
import type { ServiceCallDocument, ServiceCaller, ServiceCallKind } from './types';

interface CallerScope {
  caller: ServiceCaller;
  /** The last request the host refused, for a page's answer. */
  refused?: ServiceCallRefusedError;
}

export interface ServiceScope {
  readonly kind: ServiceCallKind;
  readonly purpose: string;
  readonly document?: ServiceCallDocument;
  /** The accepted work the next requests of this call follow up. */
  acceptedCallId?: string;
  refused?: ServiceCallRefusedError;
}

const SCOPES_KEY = Symbol.for('openmaic.service-calls.scopes');
interface Scopes {
  caller: AsyncLocalStorage<CallerScope>;
  service: AsyncLocalStorage<ServiceScope | undefined>;
}
const globalState = globalThis as typeof globalThis & { [SCOPES_KEY]?: Scopes };
const scopes = (globalState[SCOPES_KEY] ??= {
  caller: new AsyncLocalStorage<CallerScope>(),
  service: new AsyncLocalStorage<ServiceScope | undefined>(),
});

export const callerScope = (): CallerScope | undefined => scopes.caller.getStore();
export const serviceScope = (): ServiceScope | undefined => scopes.service.getStore();

/** Run work whose service calls are for `caller`, also those it leaves running. */
export function withServiceCaller<T>(caller: ServiceCaller, work: () => T): T {
  return scopes.caller.run({ caller }, work);
}

/** The work changed hands or got its course: what is sent from now on says so. */
export function updateServiceCaller(change: Partial<ServiceCaller>): void {
  const scope = callerScope();
  if (scope) scope.caller = { ...scope.caller, ...change };
}

/**
 * Run one call to a service. The requests of a `llm`, `web-search` or
 * `web-fetch` call are each work of their own. For the other kinds the call is
 * one piece of work: what is sent after the service accepted it follows it up.
 * `resume` is the id of work accepted earlier, possibly in another process.
 * `pages` are those of a part of the document the call around this one parses.
 *
 * A refusal of the host is what the call fails with, whatever the adapter made
 * of it, an empty result included. Accepted work that ended well stays: only a
 * follow-up was refused then.
 */
export async function runServiceCall<T>(
  service: {
    kind: ServiceCallKind;
    purpose: string;
    resume?: string;
    pages?: ServiceCallDocument['pages'];
  },
  call: () => Promise<T>,
): Promise<T> {
  const { kind, purpose, pages } = service;
  const scope: ServiceScope = {
    kind,
    purpose,
    ...(kind === 'document'
      ? {
          document: {
            id: serviceScope()?.document?.id ?? randomUUID(),
            ...(pages ? { pages } : {}),
          },
        }
      : {}),
    ...(service.resume ? { acceptedCallId: service.resume } : {}),
  };
  let result: T;
  try {
    result = await scopes.service.run(scope, call);
  } catch (error) {
    if (scope.refused && !serviceCallRefusal(error)) throw scope.refused;
    throw error;
  }
  if (scope.refused && !scope.acceptedCallId) throw scope.refused;
  return result;
}

/**
 * Run a model call, whose result may be a stream that is read later. A model that
 * another service is made of, such as a search by Claude, stays that service's call.
 */
export function inModelCall<T>(purpose: string, call: () => T): T {
  const around = serviceScope();
  if (around && around.kind !== 'llm') return call();
  return scopes.service.run({ kind: 'llm', purpose }, call);
}

/** Run requests inside a service call that are not to the service, such as signing in to it. */
export function outsideServiceCall<T>(work: () => T): T {
  return scopes.service.run(undefined, work);
}

/** The id of the work the current call had accepted, to resume it with later. */
export function acceptedServiceCallId(): string | undefined {
  return serviceScope()?.acceptedCallId;
}

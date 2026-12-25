/**
 * Matches a method and path against the contract's operation table.
 */
import { Value } from 'typebox/value';

import { operations, type OperationDefinition, type OperationId } from '@/runtime/contract';

export type RouteMatch =
  | {
      readonly kind: 'operation';
      readonly operationId: OperationId;
      readonly params: Record<string, string>;
    }
  | { readonly kind: 'method-not-allowed'; readonly allow: readonly string[] }
  | { readonly kind: 'not-found' };

interface CompiledRoute {
  readonly operationId: OperationId;
  readonly operation: OperationDefinition;
  readonly pattern: RegExp;
  readonly names: readonly string[];
}

const routes: readonly CompiledRoute[] = (
  Object.entries(operations) as [OperationId, OperationDefinition][]
).map(([operationId, operation]) => {
  const names: string[] = [];
  const source = operation.path
    .split(/(\{\w+\})/)
    .map((part) => {
      const name = /^\{(\w+)\}$/.exec(part)?.[1];
      if (!name) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      names.push(name);
      return '([^/]+)';
    })
    .join('');
  return { operationId, operation, pattern: new RegExp(`^${source}$`), names };
});

export function matchRoute(method: string, pathname: string): RouteMatch {
  const allow: string[] = [];
  for (const route of routes) {
    const match = route.pattern.exec(pathname);
    if (!match) continue;
    let params: Record<string, string>;
    try {
      params = Object.fromEntries(
        route.names.map((name, index) => [name, decodeURIComponent(match[index + 1]!)]),
      );
    } catch {
      return { kind: 'not-found' };
    }
    // A malformed id names nothing, as an unknown one does.
    if (route.operation.params && !Value.Check(route.operation.params, params)) {
      return { kind: 'not-found' };
    }
    if (route.operation.method === method) {
      return { kind: 'operation', operationId: route.operationId, params };
    }
    allow.push(route.operation.method);
  }
  return allow.length ? { kind: 'method-not-allowed', allow } : { kind: 'not-found' };
}

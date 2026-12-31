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

interface PathPattern {
  readonly pattern: RegExp;
  readonly names: readonly string[];
}

interface CompiledRoute extends PathPattern {
  readonly operationId: OperationId;
  readonly operation: OperationDefinition;
}

/** `/a/{id}`: a name takes one segment. A final `/*` takes the rest of the path, as `*`. */
export function compilePath(path: string): PathPattern {
  const names: string[] = [];
  const rest = path.endsWith('/*');
  const source = (rest ? path.slice(0, -1) : path)
    .split(/(\{\w+\})/)
    .map((part) => {
      const name = /^\{(\w+)\}$/.exec(part)?.[1];
      if (!name) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      names.push(name);
      return '([^/]+)';
    })
    .join('');
  if (rest) names.push('*');
  return { pattern: new RegExp(`^${source}${rest ? '(.*)' : ''}$`), names };
}

/** The decoded parameters, or undefined when the path is another one. */
export function matchPath(
  { pattern, names }: PathPattern,
  pathname: string,
): Record<string, string> | undefined {
  const match = pattern.exec(pathname);
  if (!match) return undefined;
  try {
    return Object.fromEntries(
      names.map((name, index) => [name, decodeURIComponent(match[index + 1]!)]),
    );
  } catch {
    return undefined;
  }
}

const routes: readonly CompiledRoute[] = (
  Object.entries(operations) as [OperationId, OperationDefinition][]
).map(([operationId, operation]) => ({
  operationId,
  operation,
  ...compilePath(operation.path),
}));

export function matchRoute(method: string, pathname: string): RouteMatch {
  const allow: string[] = [];
  for (const route of routes) {
    const params = matchPath(route, pathname);
    if (!params) continue;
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

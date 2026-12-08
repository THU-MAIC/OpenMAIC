import { AsyncLocalStorage } from 'node:async_hooks';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { assertServer, boundMethod, unknownKey } from '@/lib/server/host-hook-registration';

export type ClassroomAccessSurface = 'document' | 'media' | 'runtime';
export interface ClassroomAccessRequest {
  readonly principal: OwnerPrincipal;
  readonly stageId: string;
  readonly surface: ClassroomAccessSurface;
  readonly assetId?: string;
}
/** Restricts existing read/participation rights; never grants document mutation rights. */
export interface ClassroomAccessPolicy {
  readonly name: string;
  authorize(request: ClassroomAccessRequest): boolean | Promise<boolean>;
}
interface State {
  policy?: ClassroomAccessPolicy;
  sealed?: boolean;
  principals?: AsyncLocalStorage<OwnerPrincipal>;
}
const key = Symbol.for('openmaic.classroom-access');
const globalState = globalThis as typeof globalThis & { [key]?: State };
const state = (globalState[key] ??= {});

/** Register once at server boot, alongside owner authentication. Membership remains host-owned. */
export function configureClassroomAccessPolicy(policy: ClassroomAccessPolicy): void {
  assertServer('configureClassroomAccessPolicy');
  if (state.sealed || state.policy)
    throw new Error('Classroom access policy is already configured or in use');
  if (!policy || typeof policy !== 'object' || unknownKey(policy, ['name', 'authorize']))
    throw new Error('Classroom access policy expects name and authorize');
  const name = policy.name;
  const authorize = boundMethod<ClassroomAccessPolicy['authorize']>(policy, policy.authorize);
  if (typeof name !== 'string' || !name.trim() || !authorize)
    throw new Error('Classroom access policy requires a name and authorize function');
  state.policy = Object.freeze({ name, authorize });
}

export function hasClassroomAccessPolicy(): boolean {
  state.sealed = true;
  return state.policy !== undefined;
}

export function withClassroomPrincipal<T>(principal: OwnerPrincipal, operation: () => T): T {
  if (!hasClassroomAccessPolicy()) return operation();
  return (state.principals ??= new AsyncLocalStorage<OwnerPrincipal>()).run(principal, operation);
}

/** A durable server-owned learner key may identify background runtime work. */
export async function classroomPrincipal(storedOwnerId?: string): Promise<OwnerPrincipal> {
  const active = state.principals?.getStore();
  if (active) return active;
  if (storedOwnerId)
    return (await import('@/lib/server/identity/stored-owner')).principalFromStoredOwner(
      storedOwnerId,
    );
  return (await import('@/lib/server/identity/resolve')).requireContextOwner();
}

/** No configured policy performs no identity lookup and preserves the original access path. */
export async function canAccessClassroom(
  stageId: string,
  surface: ClassroomAccessSurface,
  principal?: OwnerPrincipal,
  assetId?: string,
): Promise<boolean> {
  if (!hasClassroomAccessPolicy()) return true;
  const actor = principal ?? (await classroomPrincipal());
  const decision: unknown = await state.policy!.authorize(
    Object.freeze({ principal: actor, stageId, surface, ...(assetId ? { assetId } : {}) }),
  );
  if (typeof decision !== 'boolean')
    throw new Error('Classroom access policy must return a boolean');
  return decision;
}

export class ClassroomAccessDeniedError extends Error {
  readonly code = 'CLASSROOM_ACCESS_DENIED';
  constructor() {
    super('Classroom is unavailable.');
    this.name = 'ClassroomAccessDeniedError';
  }
}
export async function assertClassroomAccess(
  stageId: string,
  surface: ClassroomAccessSurface,
  principal?: OwnerPrincipal,
): Promise<void> {
  if (!(await canAccessClassroom(stageId, surface, principal)))
    throw new ClassroomAccessDeniedError();
}

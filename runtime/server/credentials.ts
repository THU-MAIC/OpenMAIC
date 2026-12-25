/**
 * Credential handling shared by the local token and the service key.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { Value } from 'typebox/value';

import { Principal } from '@/runtime/contract';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

/** A fresh local token: 32 random bytes, base64url. */
export function generateLocalToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Constant-time equality. Both sides are hashed first, so neither the
 * comparison nor its length check depends on how much of a guess matches.
 */
export function credentialMatches(presented: string | undefined, expected: string): boolean {
  if (presented === undefined) return false;
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

/** The token of an `Authorization: Bearer <token>` header. */
export function readBearer(authorization: string | undefined): string | undefined {
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(authorization ?? '');
  return match?.[1];
}

/**
 * The principal a trusted service names in the principal header: base64url
 * JSON of a contract `Principal`. Undefined when the header is missing or does
 * not hold one.
 */
export function decodeForwardedPrincipal(header: string | undefined): OwnerPrincipal | undefined {
  if (!header || header.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(header)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!Value.Check(Principal, value)) return undefined;
  return {
    ownerId: value.ownerId,
    kind: value.kind,
    roles: new Set(value.roles),
    assurance: value.assurance,
    channel: 'runtime-service',
  };
}

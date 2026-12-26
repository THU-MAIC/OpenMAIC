/**
 * The sandbox of this installation, for its administrator only. The settings
 * are read from the database for every sandbox call, so a change holds at once
 * in the web server's process too.
 */
import type { SandboxSettings } from '@/runtime/contract';
import { json, refuse, type OperationHandler } from '@/runtime/server/handler';
import { SandboxError } from '@/lib/sandbox/errors';
import { isOwnerKnownRetired } from '@/lib/server/identity/retirement';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import {
  assertSandboxSettingsAdmin,
  sandboxSettingsView,
  saveSandboxSettings,
} from '@/lib/server/sandbox/settings';

import { ownerRetired } from './owner-command';
import { pblRefusal } from './pbl-studies';

async function asAdministrator(principal: OwnerPrincipal, act: () => Promise<SandboxSettings>) {
  if (await isOwnerKnownRetired(principal.ownerId)) return ownerRetired();
  try {
    assertSandboxSettingsAdmin(principal);
    return json<'getSandboxSettings' | 'updateSandboxSettings'>(200, await act());
  } catch (error) {
    if (error instanceof SandboxError) return pblRefusal(error)!;
    // No text, cause or stack of an SDK, not in the log either: the key can be in it.
    return refuse(
      503,
      'SANDBOX_UNAVAILABLE',
      'Sandbox operation could not be confirmed. Reconcile state before retrying a mutation.',
    );
  }
}

export const getSandboxSettings: OperationHandler<'getSandboxSettings'> = async ({ caller }) =>
  asAdministrator(caller.principal, sandboxSettingsView);

export const updateSandboxSettings: OperationHandler<'updateSandboxSettings'> = async ({
  caller,
  body,
}) => asAdministrator(caller.principal, () => saveSandboxSettings(body));

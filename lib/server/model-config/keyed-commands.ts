/**
 * The command of the Runtime contract on an owner's model settings, applied
 * once per idempotency key. The key's record and the change share one
 * transaction (`lib/persistence/runtime-commands.ts`), so every refusal throws,
 * and gives the key back: `CommandKeyReusedError`, `WorkspaceConfigConflictError`
 * when the settings changed since they were read, `ModelSettingsError`,
 * `ModelAuthorizationError` and `WorkspaceConfigInvalidError`.
 *
 * The record holds a hash of the request, never the key of a provider.
 */
import type { SlotCapability } from '@/lib/config/model-slots';
import { withOwnerTransaction } from '@/lib/persistence/owner-transaction';
import {
  acceptCommandIn,
  findAcceptedCommand,
  type AcceptedCommand,
} from '@/lib/persistence/runtime-commands';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  readWorkspaceModelConfig,
  saveWorkspaceModelConfigIn,
  WorkspaceConfigConflictError,
} from '@/lib/persistence/workspace-model-config';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { revokeReplacedCredentials } from '@/lib/server/plan-accounts/save';
import { fetchPlanStatus, reportsPlanCapabilities } from '@/lib/server/plan-status';
import { checked } from '@/lib/server/sessions/commands';

import type { ModelConfigFile } from './openmaic-yml';
import { applyModelSettingsChange, keysClearedBy, type ModelSettingsChange } from './settings';

/** An owner has one set of model settings, under this id. */
export const MODEL_SETTINGS_ID = 'model-settings';

/**
 * What a token plan's new key lacks, as its vendor says, so the provider never
 * offers a capability every call would fail. Asked only on the plan's own
 * endpoint: a key for a custom one (kept when the change leaves the endpoint
 * out) is never sent to the vendor.
 */
async function unsupportedCapabilities(
  current: ModelConfigFile | null,
  change: ModelSettingsChange,
): Promise<SlotCapability[] | undefined> {
  if (change.kind !== 'provider' || !change.apiKey || !reportsPlanCapabilities(change.preset)) {
    return undefined;
  }
  const stored = current?.providers ?? {};
  const kept = Object.hasOwn(stored, change.id) ? stored[change.id]?.baseUrl : undefined;
  const endpoint = change.baseUrl === undefined ? kept : change.baseUrl;
  if (endpoint) return undefined;
  return (await fetchPlanStatus(change.preset, change.apiKey)).unsupported;
}

export async function updateModelSettingsOnce(
  principal: OwnerPrincipal,
  key: string,
  { expectedSeq, change }: { expectedSeq: number; change: ModelSettingsChange },
): Promise<AcceptedCommand> {
  const { ownerId } = principal;
  const request = { expectedSeq, change };
  const command = { type: 'model-settings', action: 'update', key, request };
  // Before the transaction, which must not wait for a vendor. Its refusals
  // come in the transaction, after the key: a repeat is not refused for the
  // settings its first sending has changed.
  const worked = await checked(async () => {
    const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
    if (await findAcceptedCommand(pool, ownerId, command)) return null;
    const current = await readWorkspaceModelConfig(pool, ownerId);
    if ((current?.revision ?? 0) !== expectedSeq) throw new WorkspaceConfigConflictError();
    const next = await applyModelSettingsChange(current?.config ?? null, change, {
      unsupportedCapabilities: await unsupportedCapabilities(current?.config ?? null, change),
    });
    return { current, next };
  });
  return withOwnerTransaction({ source: 'request', ownerId, principal }, (tx) =>
    acceptCommandIn(tx, command, async () => {
      const result = worked();
      if (!result) throw new Error('A recorded command disappeared');
      const { current, next } = result;
      const seq = await saveWorkspaceModelConfigIn(
        tx.db,
        ownerId,
        next,
        current?.revision ?? null,
        { clearKeys: keysClearedBy(change) },
      );
      tx.afterCommit(() => revokeReplacedCredentials(current, next));
      return { id: MODEL_SETTINGS_ID, seq };
    }),
  );
}

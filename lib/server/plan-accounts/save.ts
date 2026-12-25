/**
 * Saving a plan account's credential: it takes the place of the plan's key in
 * the workspace's model configuration, so every model call, background run and
 * agent turn finds it the way it finds a typed key.
 */
import { tokenPlanPresetId } from '@/lib/config/preset-ids';
import {
  TOKEN_PLAN_PRESETS,
  type TokenPlanAccount,
  type TokenPlanPreset,
} from '@/lib/config/token-plan-presets';
import { createLogger } from '@/lib/logger';
import type { ApplyResult } from '@/lib/model-settings/client';
import { connectTokenPlan, type PlanApplyMode } from '@/lib/model-settings/token-plan';
import {
  readWorkspaceModelConfig,
  saveWorkspaceModelConfig,
  WorkspaceConfigConflictError,
  type WorkspaceModelConfig,
} from '@/lib/persistence/workspace-model-config';
import {
  applyModelSettingsChange,
  modelSettingsView,
  ModelSettingsError,
  type ModelSettingsChange,
  type ModelSettingsView,
} from '@/lib/server/model-config/settings';

import { revokeToken } from './oauth';

const log = createLogger('PlanAccounts');

type Pool = Parameters<typeof saveWorkspaceModelConfig>[0];
export type AccountPlan = TokenPlanPreset & { account: TokenPlanAccount };

export function accountPlan(id: string): AccountPlan | undefined {
  const plan = TOKEN_PLAN_PRESETS.find((entry) => entry.id === id);
  return plan?.account ? (plan as AccountPlan) : undefined;
}

/** Whether the workspace may add this plan (`allowUserKeys` in openmaic.yml). */
export function planOffered(plan: AccountPlan): boolean {
  return modelSettingsView(null).presets.some((preset) => preset.id === tokenPlanPresetId(plan.id));
}

/** Another change may be saved at the same moment: start over from what it left. */
const SAVE_ATTEMPTS = 3;

export async function savePlanCredential(
  pool: Pool,
  ownerId: string,
  plan: AccountPlan,
  credential: string,
  mode: PlanApplyMode,
): Promise<void> {
  const read = async () => {
    const stored = await readWorkspaceModelConfig(pool, ownerId);
    return { stored, view: modelSettingsView(stored) };
  };
  let saved = false;
  const apply = async (
    change: ModelSettingsChange,
    basis?: ModelSettingsView,
  ): Promise<ApplyResult> => {
    try {
      const { stored } = await read();
      if ((stored?.revision ?? null) !== (basis?.revision ?? null)) {
        throw new WorkspaceConfigConflictError();
      }
      const next = await applyModelSettingsChange(stored?.config ?? null, change);
      await saveWorkspaceModelConfig(pool, ownerId, next, stored?.revision ?? null);
      saved = true;
      revokeReplacedCredentials(stored, next);
      return { ok: true, view: (await read()).view };
    } catch (error) {
      if (error instanceof WorkspaceConfigConflictError) {
        return { ok: false, reason: 'conflict', message: error.message };
      }
      if (error instanceof ModelSettingsError) {
        return { ok: false, reason: 'invalid', code: error.code, message: error.message };
      }
      throw error;
    }
  };
  for (let attempt = 1; ; attempt += 1) {
    const { view } = await read();
    const preset = view.presets.find((entry) => entry.id === tokenPlanPresetId(plan.id));
    if (!preset) throw new Error(`The plan ${plan.id} is not offered to this workspace`);
    let result;
    try {
      result = await connectTokenPlan(apply, view, preset, credential, mode);
    } catch (error) {
      // Written already, so it is in use: the caller must not take it for unsaved.
      if (!saved) throw error;
      log.error(`${plan.name} is connected, but its models could not all be set:`, error);
      return;
    }
    if (result.status === 'done') return;
    if (result.reason === 'conflict' && attempt < SAVE_ATTEMPTS) continue;
    // The credential is saved; the models left unset are for the user to pick.
    if (result.status === 'partial') return;
    throw new Error(`The plan credential could not be saved: ${result.message}`);
  }
}

/** Revoke the plan account credentials a saved change removed or replaced, without waiting. */
export function revokeReplacedCredentials(
  previous: Pick<WorkspaceModelConfig, 'config'> | null,
  next: WorkspaceModelConfig['config'],
): void {
  const kept = new Set(Object.values(next.providers ?? {}).map((provider) => provider.apiKey));
  for (const { preset, apiKey } of Object.values(previous?.config.providers ?? {})) {
    if (!apiKey || kept.has(apiKey)) continue;
    const plan = TOKEN_PLAN_PRESETS.find((entry) => tokenPlanPresetId(entry.id) === preset);
    if (plan?.account) void revokeToken(plan.account, apiKey);
  }
}

/**
 * The `model-settings` resource: the providers of an owner and what they are
 * used for, and the checks of a provider. An owner has one set of settings; its
 * `seq` is the revision of the stored configuration, 0 while there is none. No
 * answer holds a key.
 */
import type { CheckProviderBody, UpdateModelSettingsBody } from '@/runtime/contract';
import { json, refuse, type ErrorResult, type OperationHandler } from '@/runtime/server/handler';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  readWorkspaceModelConfig,
  WorkspaceConfigConflictError,
  WorkspaceConfigInvalidError,
} from '@/lib/persistence/workspace-model-config';
import { isOwnerKnownRetired } from '@/lib/server/identity/retirement';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { updateModelSettingsOnce } from '@/lib/server/model-config/keyed-commands';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { ProviderCheckError } from '@/lib/server/model-config/provider-check-error';
import {
  checkSavedProvider,
  listSavedProviderModels,
  savedProviderQuota,
} from '@/lib/server/model-config/provider-checks';
import { SavedProviderError } from '@/lib/server/model-config/saved-provider';
import {
  modelSettingsView,
  ModelSettingsError,
  type ModelSettingsChange,
} from '@/lib/server/model-config/settings';

import { ownerCommand, ownerRetired } from './owner-command';
import { whileThePageWaits } from './service-calls';

function refusalOf(error: unknown): ErrorResult | undefined {
  if (error instanceof WorkspaceConfigConflictError) {
    return refuse(409, 'CONFLICT', 'The settings changed; reload them');
  }
  if (error instanceof ModelSettingsError) {
    return refuse(error.code === 'SLOT_LOCKED' ? 409 : 400, error.code, error.message);
  }
  if (error instanceof ModelAuthorizationError) {
    return refuse(error.httpStatus, error.code, error.message);
  }
  if (error instanceof WorkspaceConfigInvalidError) {
    return refuse(400, 'INVALID_SETTINGS', error.message);
  }
  if (error instanceof SavedProviderError) return refuse(400, 'INVALID_REQUEST', error.message);
  if (error instanceof ProviderCheckError) {
    const refusal = refuse(error.status, error.code, error.message);
    const { reason, messageKey } = error.action;
    if (reason) refusal.error.reason = reason;
    if (messageKey) refusal.error.messageKey = messageKey;
    return refusal;
  }
  return undefined;
}

/**
 * Answer for the owner whose own providers count: none for one that this very
 * request created, which has no settings yet. What a claimed owner had is the
 * account's now, and the claimed one is refused.
 */
async function forWorkspace<Answer>(
  { ownerId, assurance }: OwnerPrincipal,
  answer: (workspaceId: string | null) => Promise<Answer>,
): Promise<Answer | ErrorResult> {
  if (await isOwnerKnownRetired(ownerId)) return ownerRetired();
  try {
    return await answer(assurance === 'minted' ? null : ownerId);
  } catch (error) {
    const refusal = refusalOf(error);
    if (!refusal) throw error;
    return refusal;
  }
}

export const getModelSettings: OperationHandler<'getModelSettings'> = async ({
  caller: { principal },
}) =>
  forWorkspace(principal, async () => {
    const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
    const stored = await readWorkspaceModelConfig(pool, principal.ownerId);
    const { revision, providers, webFetchProviders, ...view } = modelSettingsView(
      stored,
      principal,
    );
    return json(200, {
      ...view,
      seq: revision ?? 0,
      ...(webFetchProviders
        ? {
            webFetchProviders: webFetchProviders.map(({ credentialPresets, ...entry }) => ({
              ...entry,
              ...(credentialPresets ? { credentialPresets: [...credentialPresets] } : {}),
            })),
          }
        : {}),
      providers: providers.map(({ accountModelsUrl, ...provider }) => ({
        ...provider,
        // The plan has the name of the entry that serves its models.
        ...(accountModelsUrl ? { accountPlan: provider.capabilities.chat!.registryId } : {}),
      })),
    });
  });

export const updateModelSettings: OperationHandler<'updateModelSettings'> = async ({
  caller,
  body: { expectedSeq, change },
  idempotencyKey,
}: {
  caller: { principal: OwnerPrincipal };
  body: UpdateModelSettingsBody;
  idempotencyKey: string;
}) =>
  ownerCommand(
    'model-settings',
    idempotencyKey,
    () =>
      updateModelSettingsOnce(caller.principal, idempotencyKey, {
        expectedSeq,
        change: change as ModelSettingsChange,
      }),
    refusalOf,
  );

export const listProviderModels: OperationHandler<'listProviderModels'> = async ({
  caller,
  params,
}) =>
  forWorkspace(caller.principal, async (workspaceId) =>
    json(200, await listSavedProviderModels(workspaceId, params.id!)),
  );

export const checkProvider: OperationHandler<'checkProvider'> = async ({
  caller,
  params,
  body,
  headers,
}) =>
  whileThePageWaits(headers, () =>
    forWorkspace(caller.principal, async (workspaceId) =>
      json(200, await checkSavedProvider(workspaceId, params.id!, body as CheckProviderBody)),
    ),
  );

export const getProviderQuota: OperationHandler<'getProviderQuota'> = async ({ caller, params }) =>
  forWorkspace(caller.principal, async (workspaceId) =>
    json(200, await savedProviderQuota(workspaceId, params.id!)),
  );

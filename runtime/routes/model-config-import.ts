/**
 * POST /api/model-config/import — merge settings a browser kept into the
 * workspace (RFC #1701): the one-way import of the provider settings earlier
 * builds stored in the browser. Body: `{ providers?, slots? }` as in
 * openmaic.yml. Existing settings always win; each item is checked like an
 * edit, and the answer lists what was imported and what was skipped and why,
 * with the new view. Safe to repeat: a second import finds everything there.
 */
import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { ownerWriteErrorResponse } from '@/lib/persistence/owner-merges';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  readWorkspaceModelConfig,
  saveWorkspaceModelConfig,
  WorkspaceConfigConflictError,
} from '@/lib/persistence/workspace-model-config';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import {
  importModelSettings,
  modelSettingsView,
  type ModelSettingsProposal,
} from '@/lib/server/model-config/settings';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Each provider and slot is checked on its own later: a malformed one is skipped. */
function isProposal(value: unknown): value is ModelSettingsProposal {
  if (!isRecord(value)) return false;
  const { providers = {}, slots = {}, ...others } = value;
  return (
    Object.keys(others).length === 0 &&
    isRecord(providers) &&
    Object.keys(providers).every((name) => name.length > 0 && name.length <= 64) &&
    isRecord(slots) &&
    Object.keys(slots).every((name) => name.length > 0)
  );
}

/** Attempts against a settings write that raced this one. */
const MAX_ATTEMPTS = 3;

export async function POST(req: Request) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });
  let proposal: ModelSettingsProposal;
  try {
    const body: unknown = await req.json();
    if (!isProposal(body)) throw new Error('invalid');
    proposal = body;
  } catch {
    return Response.json(
      { error: { code: 'INVALID_REQUEST', message: 'Expected { providers?, slots? }' } },
      { status: 400 },
    );
  }

  return withRequestOwner(req, async (owner, headers) => {
    const { ownerId } = owner;
    const queryable = (await getServerPersistenceProvider(process.env.DATABASE_URL ?? '')).pool;
    try {
      for (let attempt = 1; ; attempt++) {
        const current = await readWorkspaceModelConfig(queryable, ownerId);
        const result = await importModelSettings(current?.config ?? null, proposal);
        try {
          if (result.imported.length) {
            await saveWorkspaceModelConfig(
              queryable,
              ownerId,
              result.config,
              current?.revision ?? null,
            );
          }
        } catch (error) {
          if (error instanceof WorkspaceConfigConflictError && attempt < MAX_ATTEMPTS) continue;
          throw error;
        }
        const stored = await readWorkspaceModelConfig(queryable, ownerId);
        return Response.json(
          {
            imported: result.imported,
            skipped: result.skipped,
            view: modelSettingsView(stored, owner),
          },
          { headers },
        );
      }
    } catch (error) {
      if (error instanceof WorkspaceConfigConflictError) {
        return Response.json(
          { error: { code: 'CONFLICT', message: 'The settings kept changing; try again' } },
          { status: 409, headers },
        );
      }
      const refused = ownerWriteErrorResponse(error, headers);
      if (refused) return refused;
      throw error;
    }
  });
}

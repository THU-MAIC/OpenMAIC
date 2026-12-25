/**
 * GET/PUT /api/model-config — the workspace's model settings (RFC #1701).
 *
 * GET answers the slot tree as this workspace sees it: every slot with its own
 * assignment, its effective model and where that comes from, and whether the
 * deployment locks it; and the providers it can use, with keys masked. PUT
 * applies one change (slot assignments, a workspace provider, or removing one)
 * against the revision the caller read, and answers the new view. The owner is
 * the request's, through the owner identity seam, never a parameter.
 */
import { modelAuthorizationResponse } from '@/lib/server/api-response';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { Type, type TSchema } from 'typebox';

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { ownerWriteErrorResponse } from '@/lib/persistence/owner-merges';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  readWorkspaceModelConfig,
  saveWorkspaceModelConfig,
  WorkspaceConfigConflictError,
  WorkspaceConfigInvalidError,
} from '@/lib/persistence/workspace-model-config';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import {
  applyModelSettingsChange,
  keysClearedBy,
  modelSettingsView,
  ModelSettingsError,
  type ModelSettingsChange,
} from '@/lib/server/model-config/settings';
import { fetchPlanStatus, reportsPlanCapabilities } from '@/lib/server/plan-status';
import { revokeReplacedCredentials } from '@/lib/server/plan-accounts/save';
import type { SlotCapability } from '@/lib/config/model-slots';
import { integer, parseSchema, record, text } from '@/lib/utils/typebox';

export const runtime = 'nodejs';

function jsonError(status: number, code: string, message: string, headers: Headers) {
  return NextResponse.json({ error: { code, message } }, { status, headers });
}

async function pool() {
  return (await getServerPersistenceProvider(process.env.DATABASE_URL ?? '')).pool;
}

export async function GET(req: NextRequest) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });
  return withRequestOwner(req, async (owner, headers) => {
    const stored = await readWorkspaceModelConfig(await pool(), owner.ownerId);
    return NextResponse.json(modelSettingsView(stored, owner), { headers });
  });
}

const id = text({ min: 1, max: 128 });
/** An assignment's own shape is checked with the whole configuration it lands in. */
const assignment = Type.Union([Type.String({ minLength: 1 }), Type.Null(), record(Type.Unknown())]);
const nullish = <T extends TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));
const closed = { additionalProperties: false } as const;

const bodySchema = Type.Object(
  {
    revision: Type.Union([integer({ min: 0 }), Type.Null()]),
    change: Type.Union([
      Type.Object(
        {
          kind: Type.Literal('slots'),
          set: Type.Optional(record(assignment, (slot) => slot.length >= 1 && slot.length <= 128)),
          clear: Type.Optional(Type.Array(id)),
        },
        closed,
      ),
      Type.Object(
        {
          kind: Type.Literal('provider'),
          id,
          preset: id,
          apiKey: Type.Optional(Type.String()),
          baseUrl: nullish(Type.String({ minLength: 1 })),
          models: nullish(Type.Array(Type.String({ minLength: 1 }))),
          modelContextWindows: nullish(record(integer({ min: 1 }), Boolean)),
          modelVision: nullish(record(Type.Boolean(), Boolean)),
        },
        closed,
      ),
      Type.Object({ kind: Type.Literal('remove-provider'), id }, closed),
    ]),
  },
  closed,
);

export async function PUT(req: NextRequest) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json(
      { error: { code: 'INVALID_REQUEST', message: 'Body must be JSON' } },
      { status: 400 },
    );
  }
  const parsed = parseSchema(bodySchema, raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: { code: 'INVALID_REQUEST', message: 'Expected { revision, change }' } },
      { status: 400 },
    );
  }
  const revision = parsed.data.revision;
  const change = parsed.data.change as ModelSettingsChange;

  return withRequestOwner(req, async (owner, headers) => {
    const { ownerId } = owner;
    const queryable = await pool();
    try {
      const current = await readWorkspaceModelConfig(queryable, ownerId);
      if ((current?.revision ?? null) !== revision) {
        return jsonError(409, 'CONFLICT', 'The settings changed; reload them', headers);
      }
      // A token plan's new key: ask its vendor what the account's plan lacks,
      // so the provider never offers a capability every call would fail. Only
      // on the plan's own endpoint: a key for a custom one (kept when the
      // change leaves the endpoint out) is never sent to the vendor.
      let unsupportedCapabilities: SlotCapability[] | undefined;
      if (change.kind === 'provider' && change.apiKey && reportsPlanCapabilities(change.preset)) {
        const stored = current?.config.providers ?? {};
        const kept = Object.hasOwn(stored, change.id) ? stored[change.id]?.baseUrl : undefined;
        const endpoint = change.baseUrl === undefined ? kept : change.baseUrl;
        if (!endpoint) {
          unsupportedCapabilities = (await fetchPlanStatus(change.preset, change.apiKey))
            .unsupported;
        }
      }
      const next = await applyModelSettingsChange(current?.config ?? null, change, {
        unsupportedCapabilities,
      });
      await saveWorkspaceModelConfig(queryable, ownerId, next, revision, {
        clearKeys: keysClearedBy(change),
      });
      revokeReplacedCredentials(current, next);
      const stored = await readWorkspaceModelConfig(queryable, ownerId);
      return NextResponse.json(modelSettingsView(stored, owner), { headers });
    } catch (error) {
      const authorization = modelAuthorizationResponse(error);
      if (authorization)
        return new Response(authorization.body, {
          status: 403,
          headers: new Headers([...authorization.headers, ...headers]),
        });
      if (error instanceof ModelSettingsError) {
        return jsonError(
          error.code === 'SLOT_LOCKED' ? 409 : 400,
          error.code,
          error.message,
          headers,
        );
      }
      if (error instanceof WorkspaceConfigConflictError) {
        return jsonError(409, 'CONFLICT', 'The settings changed; reload them', headers);
      }
      if (error instanceof WorkspaceConfigInvalidError) {
        return jsonError(400, 'INVALID_SETTINGS', error.message, headers);
      }
      const refused = ownerWriteErrorResponse(error, headers);
      if (refused) return refused;
      throw error;
    }
  });
}

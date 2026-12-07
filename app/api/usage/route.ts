import { NextRequest } from 'next/server';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { OWNER_ROLES } from '@/lib/server/identity/types';
import { createLogger } from '@/lib/logger';
import { apiError, apiSuccess } from '@/lib/server/api-response';
import {
  readUsageRecords,
  type UsageRecord,
  type UsageKind,
  type UsageUnit,
} from '@/lib/server/usage-storage';

const log = createLogger('UsageAPI');

interface Bucket {
  key: string;
  kind: UsageKind;
  unit: UsageUnit;
  requests: number;
  // LLM token totals (0 for non-LLM).
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  // Non-token quantity (images / seconds / characters).
  quantity: number;
}

function emptyBucket(key: string, kind: UsageKind, unit: UsageUnit): Bucket {
  return {
    key,
    kind,
    unit,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
    quantity: 0,
  };
}

function unitOf(r: UsageRecord): UsageUnit {
  return r.unit ?? 'token';
}

function addTo(bucket: Bucket, r: UsageRecord): void {
  bucket.requests += 1;
  bucket.inputTokens += r.inputTokens;
  bucket.outputTokens += r.outputTokens;
  bucket.cacheReadTokens += r.cacheReadTokens;
  bucket.cacheCreationTokens += r.cacheCreationTokens;
  // `inputTokens` is the provider-reported prompt token total; for
  // OpenAI-compatible providers it already includes cached input tokens. Keep
  // cache read/write counts as separate breakdown fields, but don't add them
  // again to the displayed aggregate.
  bucket.totalTokens += r.inputTokens + r.outputTokens;
  bucket.quantity += r.quantity ?? 0;
}

function dayKey(createdAt: number): string {
  return new Date(createdAt).toISOString().slice(0, 10);
}

/**
 * GET /api/usage
 *
 * Aggregates authorized usage by model, day, and modality. Pure usage — no cost.
 * Defaults to self; administrators may request scope=all and user/node filters.
 */
export async function GET(req: NextRequest) {
  return withRequestOwner(req, async (principal, responseHeaders) => {
    responseHeaders.set('Cache-Control', 'private, no-store');
    try {
      const admin = principal.roles.has(OWNER_ROLES.admin);
      const userId = req.nextUrl.searchParams.get('userId') ?? undefined;
      const nodeId = req.nextUrl.searchParams.get('nodeId') ?? undefined;
      const scope = req.nextUrl.searchParams.get('scope') ?? 'self';
      if (!['self', 'all'].includes(scope) || userId === '' || nodeId === '') {
        return Response.json(
          { success: false, error: 'Invalid usage filter' },
          { status: 400, headers: responseHeaders },
        );
      }
      if (!admin && (scope === 'all' || (userId !== undefined && userId !== principal.ownerId))) {
        return Response.json(
          { success: false, error: 'Usage access denied' },
          { status: 403, headers: responseHeaders },
        );
      }
      const effectiveUser =
        admin && (scope === 'all' || userId !== undefined) ? userId : principal.ownerId;
      const monthsParam = req.nextUrl.searchParams.get('months');
      const months = monthsParam ? monthsParam.split(',').map((s) => s.trim()) : undefined;
      if (months?.some((month) => !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))) {
        return Response.json(
          { success: false, error: 'Invalid month' },
          { status: 400, headers: responseHeaders },
        );
      }

      const records = await readUsageRecords({ months, userId: effectiveUser, nodeId });

      const byModel = new Map<string, Bucket>();
      const byDay = new Map<string, Bucket>();
      const byKind = new Map<UsageKind, Bucket>();
      let totalRequests = 0;
      let totalLlmTokens = 0;

      for (const r of records) {
        totalRequests += 1;
        if (r.kind === 'llm') {
          totalLlmTokens += r.inputTokens + r.outputTokens;
        }

        const mk = r.modelString || r.modelId;
        if (!byModel.has(mk)) byModel.set(mk, emptyBucket(mk, r.kind, unitOf(r)));
        addTo(byModel.get(mk)!, r);

        const dk = dayKey(r.createdAt);
        if (!byDay.has(dk)) byDay.set(dk, emptyBucket(dk, 'llm', 'token'));
        addTo(byDay.get(dk)!, r);

        if (!byKind.has(r.kind)) byKind.set(r.kind, emptyBucket(r.kind, r.kind, unitOf(r)));
        addTo(byKind.get(r.kind)!, r);
      }

      const response = apiSuccess({
        access: { admin, scope, userId: effectiveUser ?? null, nodeId: nodeId ?? null },
        storage: process.env.DATABASE_URL?.trim() ? 'postgres' : 'local',
        totals: { requests: totalRequests, llmTokens: totalLlmTokens },
        byModel: [...byModel.values()].sort((a, b) => b.requests - a.requests),
        byDay: [...byDay.values()].sort((a, b) => a.key.localeCompare(b.key)),
        byKind: [...byKind.values()],
      });
      responseHeaders.forEach((value, name) => response.headers.append(name, value));
      response.headers.set('Cache-Control', 'private, no-store');
      return response;
    } catch (error) {
      log.error('Usage aggregation failed:', error);
      const response = apiError('INTERNAL_ERROR', 500, 'Failed to read usage');
      responseHeaders.forEach((value, name) => response.headers.append(name, value));
      return response;
    }
  });
}

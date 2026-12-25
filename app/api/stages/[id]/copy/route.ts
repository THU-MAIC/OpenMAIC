/**
 * POST /api/stages/[id]/copy — duplicate an existing course into the caller's library.
 *
 * Requirements:
 * - Accepts no request body and returns `{ id }` on success (200).
 * - Same-origin JSON request enforcement via `isSameOriginJsonRequest`.
 * - Resolves copying user through `withRequestOwner`.
 * - 404 when server persistence is disabled or the source course is missing/deleted.
 * - Performs copy using copier's owner-scoped stores.
 * - Mints fresh stage ID, new scene IDs, and new agent IDs.
 * - Rewrites every corresponding agent reference (`agentIds`, `generatedAgentConfigs`,
 *   `multiAgent.agentIds`, and speech/discussion action `agentId`).
 * - Copies referenced media into copier's own asset storage (reading original bytes
 *   and storing independent copies via `storeGeneratedAsset`). Deduplicates repeated
 *   references and rewrites them.
 * - Copies legacy `/api/classroom-media/<id>/...` files from disk using `CLASSROOMS_DIR`.
 * - Leaves external media URLs and data/blob URLs unchanged.
 * - Adds a localized `(copy)` title suffix within STAGE_NAME_MAX_LENGTH.
 * - Saves as a completed classroom through `saveCompletedClassroom`.
 * - Does not copy conversations, generation runs, publish state, folders, material links,
 *   learner progress, or quiz attempts.
 * - Refuses PBL courses with a 409 error.
 * - Enforces 1 copy in flight per owner, total media size limit per copy (500 MiB),
 *   aggregate in-flight media bytes limit across concurrent copies (500 MiB), and rate limits.
 * - On failure, releases pending asset allocations via `provider.assetStore.releasePending`.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { NextRequest } from 'next/server';
import { nanoid } from 'nanoid';

import { isDocumentWriteRefusedError, toAssetId } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';
import {
  enumerateAssetManifest,
  isConcreteMediaAddress,
  type AssetKind,
  type Slide,
} from '@openmaic/dsl';

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { slideMediaReferenceSlots } from '@/lib/media/slide-media-slots';
import { isGeneratedMediaPlaceholder } from '@/lib/media/media-ref';
import { mayNameAPoolAsset } from '@/lib/media/media-placeholder';
import { loadLocaleResource } from '@/lib/i18n/load-resource';
import { matchLocale, resolveRequestLocale, LOCALE_COOKIE } from '@/lib/i18n/resolve-locale';
import { clientIdentity } from '@/lib/server/client-identity';
import { isSameOriginJsonRequest } from '@/lib/persistence/owner-claim-http';
import { canonicalizeOwner, ownerWriteErrorResponse } from '@/lib/persistence/owner-merges';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import { resolveOwnedAsset } from '@/lib/persistence/resolve-server-asset';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { resolveAgentsForOwner, isUnknownAgentsError } from '@/lib/server/agents/registry';
import { ownerApiError, ownerJson, ownerNotFound } from '@/lib/server/agent-runtime/route-response';
import { STAGE_NAME_MAX_LENGTH } from '@/lib/server/agent-runtime/stage-limits';
import { generateClassroomId, saveCompletedClassroom } from '@/lib/server/classroom-persistence';
import { CLASSROOMS_DIR, classroomMediaMimeType } from '@/lib/server/classroom-storage';
import { isBuiltInAgentId } from '@/lib/orchestration/registry/built-in';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { resolveStageAccess } from '@/lib/server/stage-access';
import { storeGeneratedAsset, type GeneratedAssetKind } from '@/lib/server/store-generated-asset';
import type { SpeechAction } from '@/lib/types/action';
import type { SceneOutline } from '@/lib/types/generation';
import type { GeneratedAgentConfig, Scene, Stage } from '@/lib/types/stage';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

/** Maximum total media bytes allowable for a single course copy (500 MiB). */
export const MAX_COPY_MEDIA_BYTES = 500 * 1024 * 1024;
/** Maximum aggregate media bytes buffered concurrently across all in-flight copies (500 MiB). */
export const MAX_IN_FLIGHT_COPY_BYTES = MAX_COPY_MEDIA_BYTES;

/** Rate limit window in milliseconds. */
const RATE_LIMIT_WINDOW_MS = 60_000;

/** Maximum copy operations allowed per window per owner. */
const MAX_COPIES_PER_WINDOW = 10;
/** Stricter per-client-identity budget for anonymous callers, whose owner id can be minted. */
const MAX_ANONYMOUS_COPIES_PER_WINDOW = 3;
const MAX_COPIES_IN_FLIGHT = 4;
/** Anonymous copies get their own small concurrency budget so they cannot occupy every slot. */
const MAX_ANONYMOUS_COPIES_IN_FLIGHT = 2;

/** Track active in-flight copies per rate-limit bucket (owner, or anonymous client identity). */
const inFlightCopies = new Set<string>();
const inFlightOperations = new Set<string>();
const inFlightAnonymous = new Set<string>();
/** Aggregate media bytes currently reserved/buffered by all in-flight copy operations. */
let inFlightMediaBytes = 0;

/** Sliding window timestamps for rate limiting per owner. */
const copyTimestamps = new Map<string, number[]>();

/** Reset in-memory concurrency and rate limit state (for tests). */
export function _resetCopyLimitsForTesting(): void {
  inFlightCopies.clear();
  inFlightOperations.clear();
  inFlightAnonymous.clear();
  inFlightMediaBytes = 0;
  copyTimestamps.clear();
}

class CopyStorageFullError extends Error {
  constructor(message = 'Asset storage quota exceeded.') {
    super(message);
    this.name = 'CopyStorageFullError';
  }
}

class CopyPayloadTooLargeError extends Error {
  constructor(message = 'Course media exceeds maximum allowable size for copy (500MB).') {
    super(message);
    this.name = 'CopyPayloadTooLargeError';
  }
}

class CopyInFlightLimitError extends Error {
  constructor(message = 'Server is busy copying other courses. Please try again shortly.') {
    super(message);
    this.name = 'CopyInFlightLimitError';
  }
}

const LEGACY_MEDIA_PATH = /^\/api\/classroom-media\/([^/]+)\/(media|audio)\/([^/]+)$/;

function legacyMediaFile(value: string | undefined, legacyId: string): string | null {
  if (!value || !value.includes('/api/classroom-media/')) return null;
  let pathname: string;
  try {
    pathname = new URL(value, 'http://localhost').pathname;
  } catch {
    return null;
  }
  const match = LEGACY_MEDIA_PATH.exec(pathname);
  if (!match) return null;
  let classroomId: string;
  let fileName: string;
  try {
    classroomId = decodeURIComponent(match[1]!);
    fileName = decodeURIComponent(match[3]!);
  } catch {
    return null;
  }
  if (classroomId !== legacyId) return null;
  if (fileName === '.' || fileName === '..' || /[/\\\0]/.test(fileName)) return null;
  return path.join(match[2]!, fileName);
}

/** Number of bytes an inline `data:` URL contributes to the copy media cap. */
function dataUrlByteLength(ref: string): number {
  const comma = ref.indexOf(',');
  if (comma === -1) return 0;
  const header = ref.slice(0, comma);
  const payload = ref.slice(comma + 1);
  if (/;base64$/i.test(header)) return Math.ceil(Buffer.byteLength(payload, 'base64'));
  return Buffer.byteLength(payload, 'utf8');
}

function assetKindFor(mimeType: string, poster: boolean): GeneratedAssetKind {
  if (poster) return 'poster';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';
  return 'image';
}

function resolveRequestLanguage(req: Request): string {
  const userLocaleHeader = req.headers.get('x-user-locale');
  if (userLocaleHeader) {
    const matched = matchLocale(userLocaleHeader);
    if (matched) return matched;
  }
  const cookieHeader = req.headers.get('cookie') ?? '';
  const cookies = Object.fromEntries(
    cookieHeader.split(';').map((c) => {
      const [k, ...v] = c.trim().split('=');
      return [k, v.join('=')];
    }),
  );
  return resolveRequestLocale({
    cookie: cookies[LOCALE_COOKIE],
    acceptLanguage: req.headers.get('accept-language'),
  });
}

export async function POST(req: NextRequest, { params }: Params) {
  if (!isServerPersistenceConfigured()) {
    return new Response('Not found', { status: 404 });
  }

  if (!isSameOriginJsonRequest(req)) {
    return ownerApiError(
      'CROSS_ORIGIN_REFUSED',
      403,
      'Copy requests must be same-origin JSON requests.',
      new Headers(),
    );
  }

  return withRequestOwner(req, async (principal, responseHeaders) => {
    const { ownerId } = principal;
    const anonymous = principal.kind === 'anonymous';
    // An anonymous owner id is minted per missing cookie, so budget anonymous
    // callers by a key they cannot mint: the client identity (IP behind a
    // trusted proxy, or one shared bucket when proxy headers are untrusted).
    const rateLimitKey = anonymous ? `anon:${clientIdentity(req)}` : `owner:${ownerId}`;
    const maxCopiesPerWindow = anonymous ? MAX_ANONYMOUS_COPIES_PER_WINDOW : MAX_COPIES_PER_WINDOW;

    // Concurrency limits: one copy per bucket, a small process-wide cap, and
    // a separate anonymous cap so anonymous copies cannot occupy every slot.
    if (
      inFlightCopies.has(rateLimitKey) ||
      inFlightOperations.size >= MAX_COPIES_IN_FLIGHT ||
      (anonymous && inFlightAnonymous.size >= MAX_ANONYMOUS_COPIES_IN_FLIGHT)
    ) {
      return ownerApiError(
        'CONCURRENT_COPY_LIMIT',
        429,
        'A copy operation is already in progress for this account.',
        responseHeaders,
      );
    }

    // Rate limit: max per window per bucket, pruning expired timestamps as we go.
    const now = Date.now();
    for (const [key, values] of copyTimestamps) {
      const active = values.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
      if (active.length === 0) copyTimestamps.delete(key);
      else copyTimestamps.set(key, active);
    }
    const timestamps = copyTimestamps.get(rateLimitKey) ?? [];
    if (timestamps.length >= maxCopiesPerWindow) {
      return ownerApiError(
        'RATE_LIMITED',
        429,
        'Too many copy requests. Please wait a moment and try again.',
        responseHeaders,
      );
    }

    timestamps.push(now);
    copyTimestamps.set(rateLimitKey, timestamps);
    inFlightCopies.add(rateLimitKey);
    const operationId = nanoid(12);
    inFlightOperations.add(operationId);
    if (anonymous) inFlightAnonymous.add(operationId);

    try {
      const { id: sourceStageId } = await params;

      // Check course access and tombstone status.
      const access = await resolveStageAccess(sourceStageId, principal);
      if (!access || access.deletedAt !== null) {
        return ownerNotFound(responseHeaders);
      }
      if (!access.generationComplete) {
        return ownerApiError(
          'COURSE_GENERATING',
          409,
          'This course is still generating and cannot be copied yet.',
          responseHeaders,
        );
      }

      // Load source document through owner-scoped store.
      const copierStore = await getOwnerScopedDocumentStore(principal);
      const sourceDocument = await copierStore.loadDocument(sourceStageId);
      if (!sourceDocument) {
        return ownerNotFound(responseHeaders);
      }

      // PBL documents may contain learner state; refuse all PBL copies for now.
      if (sourceDocument.scenes.some((scene) => scene.content?.type === 'pbl')) {
        return ownerApiError(
          'PBL_COPY_UNSUPPORTED',
          409,
          'Courses containing PBL projects cannot be copied.',
          responseHeaders,
        );
      }

      // Determine localized copy suffix and new course title.
      const lang = resolveRequestLanguage(req);
      let copySuffix = '(copy)';
      try {
        const resource = await loadLocaleResource(lang);
        const nav = (resource.edit as Record<string, unknown> | undefined)?.nav;
        if (nav && typeof (nav as Record<string, unknown>).copySuffix === 'string') {
          copySuffix = (nav as Record<string, string>).copySuffix;
        }
      } catch {
        // Fall back to default '(copy)'.
      }

      const suffix = ` ${copySuffix}`;
      let baseName = (sourceDocument.stage.name || '').trim();
      if (baseName.length + suffix.length > STAGE_NAME_MAX_LENGTH) {
        baseName = baseName.slice(0, Math.max(0, STAGE_NAME_MAX_LENGTH - suffix.length)).trim();
      }
      const newStageName = `${baseName}${suffix}`;

      // Generate new IDs.
      const newStageId = generateClassroomId();
      const sceneIdMap = new Map<string, string>();
      for (const scene of sourceDocument.scenes) {
        sceneIdMap.set(scene.id, `scene-${nanoid(12)}`);
      }

      const generatedAgentIds = new Set(
        (sourceDocument.stage.generatedAgentConfigs ?? []).map((cfg) => cfg.id),
      );
      const referencedAgentIds = new Set<string>();
      for (const id of sourceDocument.stage.agentIds ?? []) referencedAgentIds.add(id);
      for (const scene of sourceDocument.scenes) {
        for (const id of scene.multiAgent?.agentIds ?? []) referencedAgentIds.add(id);
        for (const action of scene.actions ?? []) {
          const agentId = (action as { agentId?: unknown }).agentId;
          if (typeof agentId === 'string') referencedAgentIds.add(agentId);
        }
      }
      const customAgentIds = [...referencedAgentIds].filter(
        (id) => !generatedAgentIds.has(id) && !isBuiltInAgentId(id),
      );
      let copiedCustomAgentConfigs: GeneratedAgentConfig[] = [];
      if (customAgentIds.length > 0) {
        let customAgents;
        try {
          customAgents = await resolveAgentsForOwner(access.ownerId, customAgentIds);
        } catch (error) {
          if (isUnknownAgentsError(error)) {
            return ownerApiError(
              'AGENT_UNAVAILABLE',
              409,
              'This course uses an agent that is no longer available to copy.',
              responseHeaders,
            );
          }
          throw error;
        }
        for (const agent of customAgents) generatedAgentIds.add(agent.id);
        copiedCustomAgentConfigs = customAgents.map((agent) => ({
          id: agent.id,
          name: agent.name,
          role: agent.role,
          persona: agent.persona,
          avatar: agent.avatar,
          color: agent.color,
          priority: agent.priority,
          ...(agent.voiceConfig ? { voiceConfig: agent.voiceConfig } : {}),
          ...(agent.voiceDesign ? { voiceDesign: agent.voiceDesign } : {}),
        }));
      }
      const agentIdMap = new Map<string, string>();
      const getNewAgentId = (oldId: string): string => {
        if (!generatedAgentIds.has(oldId)) return oldId;
        let mapped = agentIdMap.get(oldId);
        if (!mapped) {
          const prefix = oldId.startsWith('gen-') ? 'gen-' : 'agent-';
          mapped = `${prefix}${nanoid(8)}`;
          agentIdMap.set(oldId, mapped);
        }
        return mapped;
      };

      // Rewrite agent references in stage.
      const newStage: Stage = {
        ...structuredClone(sourceDocument.stage),
        id: newStageId,
        name: newStageName,
        createdAt: now,
        updatedAt: now,
        ...(sourceDocument.stage.agentIds
          ? { agentIds: sourceDocument.stage.agentIds.map(getNewAgentId) }
          : {}),
        ...(sourceDocument.stage.generatedAgentConfigs !== undefined ||
        copiedCustomAgentConfigs.length > 0
          ? {
              generatedAgentConfigs: [
                ...(sourceDocument.stage.generatedAgentConfigs ?? []),
                ...copiedCustomAgentConfigs,
              ].map((cfg) => ({
                ...cfg,
                id: getNewAgentId(cfg.id),
              })),
            }
          : {}),
      };

      // Clear non-copied properties: folder, public/publish state.
      delete (newStage as unknown as Record<string, unknown>).folderId;
      delete (newStage as unknown as Record<string, unknown>).isPublic;
      delete (newStage as unknown as Record<string, unknown>).publishedAt;

      // Rewrite scenes and their agent references.
      const newScenes: Scene[] = sourceDocument.scenes.map((scene) => {
        const cloned = structuredClone(scene);
        cloned.id = sceneIdMap.get(scene.id) ?? `scene-${nanoid(12)}`;
        cloned.stageId = newStageId;
        if (cloned.outlineId) {
          cloned.outlineId = sceneIdMap.get(cloned.outlineId) ?? cloned.outlineId;
        }

        if (cloned.multiAgent?.agentIds) {
          cloned.multiAgent = {
            ...cloned.multiAgent,
            agentIds: cloned.multiAgent.agentIds.map(getNewAgentId),
          };
        }

        if (Array.isArray(cloned.actions)) {
          for (const action of cloned.actions) {
            if (typeof (action as { agentId?: unknown }).agentId === 'string') {
              (action as { agentId: string }).agentId = getNewAgentId(
                (action as { agentId: string }).agentId,
              );
            }
          }
        }

        return cloned;
      });

      // Rewrite outlines.
      const sourceOutline = sourceDocument.outline as { outlines?: SceneOutline[] } | undefined;
      const newOutlines: SceneOutline[] = (sourceOutline?.outlines ?? []).map(
        (outline: SceneOutline) => ({
          ...structuredClone(outline),
          id: sceneIdMap.get(outline.id) ?? outline.id,
        }),
      );

      // Media copying & allocation tracking.
      const connectionString = process.env.DATABASE_URL ?? '';
      const provider = await getServerPersistenceProvider(connectionString);
      const queryable = provider.pool as unknown as Queryable;
      const allocations: string[] = [];
      let totalMediaBytes = 0;
      const refToNewAssetId = new Map<string, string>();

      const cleanupAllocations = async () => {
        if (allocations.length === 0) return;
        // A claim can retire the anonymous owner mid-copy and rekey the
        // allocations to the account; release under the current owner.
        let releaseOwnerId = ownerId;
        try {
          releaseOwnerId = await canonicalizeOwner(queryable, ownerId);
        } catch {
          // Best effort: fall back to the resolving owner.
        }
        const principal = assetPrincipalForOwner(releaseOwnerId);
        for (const assetId of allocations) {
          try {
            await provider.assetStore.releasePending(principal, toAssetId(assetId));
          } catch {
            // Best effort release; collector reclaims pending assets after TTL.
          }
        }
      };

      // Helper to copy an individual media reference.
      const copyMediaReference = async (
        ref: string,
        isPoster: boolean,
        kindHint: AssetKind,
        countInlineData = true,
      ): Promise<string | null> => {
        if (!ref || ref.trim() === '') return null;

        const cached = refToNewAssetId.get(ref);
        if (cached !== undefined) return cached;

        // Check if it's a legacy classroom-media file.
        const legacyFile = legacyMediaFile(ref, sourceStageId);
        if (legacyFile) {
          let classroomRoot: string | null = null;
          try {
            classroomRoot = await fs.realpath(path.join(CLASSROOMS_DIR, sourceStageId));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            classroomRoot = null;
          }

          if (classroomRoot) {
            try {
              const realPath = await fs.realpath(path.join(classroomRoot, legacyFile));
              if (realPath.startsWith(classroomRoot + path.sep)) {
                const stat = await fs.stat(realPath);
                const remaining = MAX_COPY_MEDIA_BYTES - totalMediaBytes;
                if (stat.size > remaining) {
                  throw new CopyPayloadTooLargeError();
                }
                if (stat.size > MAX_IN_FLIGHT_COPY_BYTES - inFlightMediaBytes) {
                  throw new CopyInFlightLimitError();
                }
                let reservedBytes = stat.size;
                inFlightMediaBytes += reservedBytes;
                try {
                  const bytes = await fs.readFile(realPath);
                  if (bytes.byteLength > reservedBytes) {
                    const delta = bytes.byteLength - reservedBytes;
                    if (delta > MAX_IN_FLIGHT_COPY_BYTES - inFlightMediaBytes) {
                      throw new CopyInFlightLimitError();
                    }
                    inFlightMediaBytes += delta;
                    reservedBytes = bytes.byteLength;
                  }
                  totalMediaBytes += bytes.byteLength;
                  if (totalMediaBytes > MAX_COPY_MEDIA_BYTES) {
                    throw new CopyPayloadTooLargeError();
                  }

                  const mimeType =
                    classroomMediaMimeType(path.extname(realPath)) ?? 'application/octet-stream';
                  const stored = await storeGeneratedAsset({
                    ownerId,
                    stageId: newStageId,
                    bytes,
                    mimeType,
                    kind: assetKindFor(mimeType, isPoster),
                  });

                  if (stored.status === 'refused') {
                    throw new CopyStorageFullError();
                  }

                  refToNewAssetId.set(ref, stored.assetId);
                  allocations.push(stored.assetId);
                  return stored.assetId;
                } finally {
                  inFlightMediaBytes = Math.max(0, inFlightMediaBytes - reservedBytes);
                }
              }
            } catch (err) {
              if (
                err instanceof CopyPayloadTooLargeError ||
                err instanceof CopyInFlightLimitError ||
                err instanceof CopyStorageFullError
              ) {
                throw err;
              }
              // Missing or unreadable legacy file leaves reference unchanged.
            }
          }
          return null;
        }

        // External URLs (http/https/data/blob) not matching legacy media remain unchanged.
        if (/^data:/i.test(ref)) {
          // Inline data URLs are embedded unchanged in the copied document, but
          // their bytes still count toward the copy media cap so a data-heavy
          // course cannot bypass it without allocating assets. Only account for
          // them during the rewrite pass so manifest pre-copying does not count
          // the same reference twice.
          if (countInlineData) {
            const dataBytes = dataUrlByteLength(ref);
            const remaining = MAX_COPY_MEDIA_BYTES - totalMediaBytes;
            if (dataBytes > remaining || totalMediaBytes + dataBytes > MAX_COPY_MEDIA_BYTES) {
              throw new CopyPayloadTooLargeError();
            }
            totalMediaBytes += dataBytes;
          }
          return null;
        }

        if (isConcreteMediaAddress(ref)) {
          return null;
        }

        // Dedicated pool asset reference resolution.
        if (mayNameAPoolAsset(ref)) {
          const perCourseRemaining = MAX_COPY_MEDIA_BYTES - totalMediaBytes;
          const globalRemaining = Math.max(0, MAX_IN_FLIGHT_COPY_BYTES - inFlightMediaBytes);
          if (globalRemaining === 0) {
            throw new CopyInFlightLimitError();
          }
          const limitedByGlobal = globalRemaining < perCourseRemaining;
          const readCap = limitedByGlobal ? globalRemaining : perCourseRemaining;

          // Reserve synchronously before awaiting resolution so concurrent copies
          // cannot each compute the same readCap and materialize buffers beyond
          // MAX_IN_FLIGHT_COPY_BYTES. Once resolved, shrink the reservation to
          // the actual byte length; release the rest in finally.
          let reservedBytes = readCap;
          inFlightMediaBytes += reservedBytes;
          try {
            let resolution = await resolveOwnedAsset(
              ref,
              access.ownerId,
              connectionString,
              readCap,
            );
            if (resolution.status === 'missing' && access.ownerId !== ownerId) {
              resolution = await resolveOwnedAsset(ref, ownerId, connectionString, readCap);
            }

            if (resolution.status === 'too_large') {
              if (limitedByGlobal) {
                throw new CopyInFlightLimitError();
              }
              throw new CopyPayloadTooLargeError();
            }

            if (resolution.status === 'resolved') {
              const byteLength = resolution.buffer.byteLength;
              if (totalMediaBytes + byteLength > MAX_COPY_MEDIA_BYTES) {
                throw new CopyPayloadTooLargeError();
              }
              if (byteLength <= reservedBytes) {
                inFlightMediaBytes = Math.max(0, inFlightMediaBytes - (reservedBytes - byteLength));
                reservedBytes = byteLength;
              } else {
                const delta = byteLength - reservedBytes;
                if (delta > MAX_IN_FLIGHT_COPY_BYTES - inFlightMediaBytes) {
                  throw new CopyInFlightLimitError();
                }
                inFlightMediaBytes += delta;
                reservedBytes = byteLength;
              }
              totalMediaBytes += byteLength;

              const generatedKind: GeneratedAssetKind =
                isPoster || kindHint === 'poster'
                  ? 'poster'
                  : resolution.mimeType.startsWith('video/')
                    ? 'video'
                    : resolution.mimeType.startsWith('audio/')
                      ? 'audio'
                      : 'image';

              const stored = await storeGeneratedAsset({
                ownerId,
                stageId: newStageId,
                bytes: resolution.buffer,
                mimeType: resolution.mimeType,
                kind: generatedKind,
              });

              if (stored.status === 'refused') {
                throw new CopyStorageFullError();
              }

              refToNewAssetId.set(ref, stored.assetId);
              allocations.push(stored.assetId);
              return stored.assetId;
            }
          } finally {
            inFlightMediaBytes = Math.max(0, inFlightMediaBytes - reservedBytes);
          }
        }

        return null;
      };

      try {
        // Enumerate manifest to discover all referenced media and pre-copy them.
        const manifest = enumerateAssetManifest({
          stage: newStage,
          scenes: newScenes,
        });

        for (const entry of manifest.entries) {
          const isPoster = entry.kind === 'poster';
          await copyMediaReference(entry.ref, isPoster, entry.kind, false);
        }

        // Collect slides for media slot processing and rewriting.
        const slides: Pick<Slide, 'background' | 'elements'>[] = [...(newStage.whiteboard ?? [])];
        for (const scene of newScenes) {
          if (scene.content?.type === 'slide') slides.push(scene.content.canvas);
          slides.push(...(scene.whiteboards ?? []));
        }

        for (const slide of slides) {
          const slots = [...slideMediaReferenceSlots(slide)];
          const rewrittenVideos = new Map<number, string>();

          for (const slot of slots) {
            const currentRef = slot.read();
            if (!currentRef) continue;
            const isPoster = slot.kind === 'video-poster';
            const kindHint: AssetKind =
              slot.kind === 'video-poster'
                ? 'poster'
                : slot.kind === 'video-src' || slot.kind === 'video-media-ref'
                  ? 'video'
                  : slot.kind === 'audio-src'
                    ? 'audio'
                    : 'image';

            const newAssetId = await copyMediaReference(currentRef, isPoster, kindHint);
            if (newAssetId) {
              slot.write(newAssetId);
              if (slot.kind === 'video-src' && slot.elementIndex !== undefined) {
                rewrittenVideos.set(slot.elementIndex, newAssetId);
              }
            }
          }

          for (const slot of slots) {
            if (slot.kind !== 'video-media-ref' || slot.elementIndex === undefined) continue;
            const assetId = rewrittenVideos.get(slot.elementIndex);
            if (assetId && isGeneratedMediaPlaceholder(slot.read())) {
              slot.write(assetId);
            }
          }
        }

        // Process speech actions.
        for (const scene of newScenes) {
          for (const action of scene.actions ?? []) {
            if (action.type !== 'speech') continue;
            const speech = action as SpeechAction & { audioUrl?: string };
            let newAssetId = speech.audioId
              ? await copyMediaReference(speech.audioId, false, 'audio')
              : null;
            if (!newAssetId && speech.audioUrl) {
              newAssetId = await copyMediaReference(speech.audioUrl, false, 'audio');
            }
            if (newAssetId) {
              delete speech.audioUrl;
              speech.audioId = newAssetId;
            }
          }
        }

        // Process stage videoManifest.
        if (newStage.videoManifest) {
          const rewrittenManifest: Stage['videoManifest'] = {};
          for (const [oldRef, entry] of Object.entries(newStage.videoManifest)) {
            const newAssetId = await copyMediaReference(oldRef, false, 'video');
            rewrittenManifest[newAssetId ?? oldRef] = entry;
          }
          newStage.videoManifest = rewrittenManifest;
        }

        // Save through the request's owner-scoped store so host create
        // authorization (`authorizeCreate`) always runs. If a concurrent claim
        // retired this anonymous owner mid-copy, `OwnerRetiredError` propagates
        // to the catch block, releases pending allocations under the post-claim
        // owner, and returns `ownerWriteErrorResponse` so the client retries.
        await saveCompletedClassroom(principal, {
          stage: newStage,
          scenes: newScenes,
          outlines: newOutlines,
        });

        return ownerJson({ id: newStageId }, 200, responseHeaders);
      } catch (error) {
        await cleanupAllocations();

        if (error instanceof CopyStorageFullError) {
          return ownerApiError(
            'ASSET_QUOTA_EXCEEDED',
            507,
            'Asset storage quota exceeded.',
            responseHeaders,
          );
        }

        if (error instanceof CopyInFlightLimitError) {
          return ownerApiError('CONCURRENT_COPY_LIMIT', 429, error.message, responseHeaders);
        }

        if (error instanceof CopyPayloadTooLargeError) {
          return ownerApiError('INVALID_REQUEST', 413, error.message, responseHeaders);
        }

        const claimed = ownerWriteErrorResponse(error, responseHeaders);
        if (claimed) return claimed;

        if (isDocumentWriteRefusedError(error)) {
          return ownerApiError('CREATE_REFUSED', 403, error.message, responseHeaders);
        }

        throw error;
      }
    } finally {
      inFlightCopies.delete(rateLimitKey);
      inFlightOperations.delete(operationId);
      if (anonymous) inFlightAnonymous.delete(operationId);
    }
  });
}

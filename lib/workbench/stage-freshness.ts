'use client';

/**
 * The canvas's narrow freshness read path (Mono #1960 Part 2).
 *
 * The old `useWorkbenchCourseSync` re-read the WHOLE document on every
 * checkpoint (`loadDocument` → ~100kB p50 / 199kB p90) and replaced the
 * entire `scenes` array. This module is the other half of the replacement:
 * pure client functions for the manifest diff and the batch scene fetch, kept
 * free of React so the acceptance suite can drive them (and the sync hook in
 * `use-workbench-session.ts`) against mocked fetches.
 *
 * The contract with the server is the Runtime's, under `/api/v1`:
 *   GET /v1/courses/:id/snapshot              → the course and its scenes' revs
 *   GET /v1/courses/:id/scenes?ids=a,b,c      → those scenes, some at a time
 *
 * Revision comparison is `!==`, not `>`: revs never roll back today (Part 1
 * guarantees it), but inequality is more robust and costs nothing.
 *
 * Two failure-mode distinctions live here (cr D1-F2 / D3-F1):
 *   - manifest availability is a tri-state (`ManifestFetchResult`): STRUCTURAL
 *     missing (self-hosted / 404 — no server state to protect) is different
 *     from a TRANSIENT failure (-live 5xx / network — the server MAY hold
 *     newer content, so writes must not sail through);
 *   - the batch scene fetch chunks ids below the server's per-request cap, so
 *     a real course of a few hundred scenes never trips the endpoint's 400.
 */
import type { GeneratedAgentConfig, Scene } from '@/lib/types/stage';
import { createRuntimeClient, RuntimeApiError } from '@/runtime/contract/generated/sdk';

/** No token: the web server resolves the owner from the page's own identity. */
const runtime = createRuntimeClient({
  baseUrl: '/api',
  fetch: (url, init) => fetch(url, { ...init, credentials: 'include', cache: 'no-store' }),
});

export interface StageManifestScene {
  id: string;
  order: number;
  rev: number;
}

export interface StageManifest {
  rev: number;
  scenes: StageManifestScene[];
}

/** A scene id that changed, was added, or disappeared since the last render. */
export interface StageManifestDiff {
  /** Present in both, but rev or order differs. */
  readonly changed: readonly string[];
  /** Present in the fresh manifest but not in the rendered one. */
  readonly added: readonly string[];
  /** Present in the rendered manifest but not in the fresh one. */
  readonly removed: readonly string[];
}

/** `null` rendered manifest (first sync) treats every live scene as new. */
export function diffStageManifest(
  rendered: StageManifest | null,
  fresh: StageManifest,
): StageManifestDiff {
  if (!rendered) {
    return { changed: [], added: fresh.scenes.map((s) => s.id), removed: [] };
  }
  const renderedById = new Map(rendered.scenes.map((s) => [s.id, s]));
  const changed: string[] = [];
  const added: string[] = [];
  for (const scene of fresh.scenes) {
    const previous = renderedById.get(scene.id);
    if (!previous) {
      added.push(scene.id);
    } else if (previous.rev !== scene.rev || previous.order !== scene.order) {
      changed.push(scene.id);
    }
  }
  const freshIds = new Set(fresh.scenes.map((s) => s.id));
  const removed = rendered.scenes.map((s) => s.id).filter((id) => !freshIds.has(id));
  return { changed, added, removed };
}

/**
 * The manifest fetch answer, classified by what a caller may conclude.
 *
 * - `ok` — a real manifest; compare against the store's baseline. `name` is
 *   the course's name at that rev.
 * - `missing` — STRUCTURAL absence: self-hosted builds (no PG — the endpoint
 *   cannot exist) and 404 (no such course / tombstoned). There is no older
 *   server state to protect, so save paths may proceed (fail open). A course
 *   the owner may read but not write is not followed, and counts as missing.
 * - `transient` — a retryable failure (-live 5xx / network error / malformed
 *   body): the server MAY hold newer content this browser has not seen, so
 *   save paths must NOT proceed; the freshness sync retries on its clock.
 *
 * The two are deliberately NOT collapsed into one "unavailable": a
 * self-hosted save that "deferred on failure" would never land (its manifest
 * is structurally missing forever), while a -live save that fail-opens on a
 * transient 5xx could delete agent-committed pages (cr D1-F2).
 */
export type ManifestFetchResult =
  | { status: 'ok'; manifest: StageManifest; name: string }
  | { status: 'missing' }
  | { status: 'transient' };

/**
 * Read the course's snapshot as the freshness manifest. Never throws: network
 * errors (a read hung past the timeout included — see `withReadTimeout`) and bad
 * answers come back as `{status:'transient'}` so the caller can tell them apart
 * from a structural `{status:'missing'}` (404 — no server state to protect).
 */
export async function fetchStageManifest(stageId: string): Promise<ManifestFetchResult> {
  try {
    const snapshot = await withReadTimeout((signal) =>
      runtime.getCourseSnapshot({ id: stageId }, { signal }),
    );
    if (!Array.isArray(snapshot.scenes)) return { status: 'transient' };
    if (!snapshot.owned) return { status: 'missing' };
    return {
      status: 'ok',
      manifest: {
        rev: snapshot.seq,
        scenes: snapshot.scenes.map(({ id, order, seq }) => ({ id, order, rev: seq })),
      },
      name: snapshot.name,
    };
  } catch (error) {
    if (error instanceof RuntimeApiError && error.status === 404) return { status: 'missing' };
    return { status: 'transient' };
  }
}

/** Whether the course is there and someone else's: the Runtime answers 404 to a change of either. */
export async function isCourseOfAnother(stageId: string): Promise<boolean> {
  try {
    const { owned } = await withReadTimeout((signal) =>
      runtime.getCourseSnapshot({ id: stageId }, { signal }),
    );
    return owned === false;
  } catch {
    return false;
  }
}

/**
 * Upper bound for ONE batch request — the server's own cap on `?ids=` (the
 * contract's limit on the scenes operation). The client chunks below it so a
 * real course of a few hundred scenes never trips the endpoint's 400 (cr
 * D3-F1); the server cap itself stays as the anti-abuse bound.
 */
const SCENE_BATCH_CHUNK_IDS = 200;

/**
 * Upper bound for one freshness read (manifest, batch scenes, roster).
 *
 * These reads share the page's origin with the app's held SSE streams (the
 * chat session, the notifications) and, on an HTTP/1.1 origin such as the
 * dev server, its HMR socket. Browsers allow six
 * connections per HTTP/1.1 origin; when never-ending streams hold all of
 * them, a queued fetch hangs FOREVER — Chromium has no fetch timeout, so one
 * such read would hold a sync pass open indefinitely: the pass's in-flight
 * gate swallows every later trigger (notifications, tab focus, save
 * settlements) and the fallback clock is never re-armed, both because the
 * pass's `finally` never runs. The course's canvas would then never converge
 * until a reload.
 *
 * So every read is aborted into the pass's EXISTING failure paths — manifest
 * `transient` (throw → retry budget), batch scenes `[]` (the pass-abort
 * guard) or roster `null` (retry on the next pass) — none of which advances
 * a baseline. The pass ends, the gate reopens, the clocks keep ticking, and
 * the next pass re-issues the read on a fresh connection. 15 s is far above
 * any real transfer for these tiny JSON reads and far below "stuck".
 *
 * The deadline covers the WHOLE read, not just the headers: `fetch()` already
 * resolves when the response head arrives, so a transfer whose JSON body then
 * stalls would outlive a deadline cleared at header time and wedge the pass
 * all the same. Callers therefore hand in the body read, and the timer stays
 * armed until it settles.
 */
const STAGE_SYNC_READ_TIMEOUT_MS = 15_000;

/**
 * One read, its response body included, aborted after
 * {@link STAGE_SYNC_READ_TIMEOUT_MS} so a queued-forever request (or a stalled
 * body) cannot wedge a pass.
 */
async function withReadTimeout<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STAGE_SYNC_READ_TIMEOUT_MS);
  try {
    return await read(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch exactly the requested scenes. The ids are split into ≤200-id chunks
 * and fetched concurrently; a chunk that fails (non-OK / malformed) simply
 * contributes no scenes, and the caller keeps those ids out of its rendered
 * manifest so the next diff retries them (partial failure is fine — cr
 * D3-F3). A response where EVERY chunk failed resolves `[]`, which the caller
 * must treat as "could not fetch, do not advance the baseline" (cr D3-F1).
 */
export async function fetchScenesByIds(
  stageId: string,
  ids: readonly string[],
  onTransientFailure?: () => void,
): Promise<Scene[]> {
  if (ids.length === 0) return [];
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += SCENE_BATCH_CHUNK_IDS) {
    chunks.push(ids.slice(i, i + SCENE_BATCH_CHUNK_IDS));
  }
  const perChunk = await Promise.all(
    chunks.map((chunk) => fetchSceneChunk(stageId, chunk, onTransientFailure)),
  );
  return perChunk.flat();
}

/** One chunk, which the server may answer in several parts: large scenes do not fit in one. */
async function fetchSceneChunk(
  stageId: string,
  ids: readonly string[],
  onTransientFailure?: () => void,
): Promise<Scene[]> {
  const scenes: Scene[] = [];
  let wanted = ids;
  while (wanted.length > 0) {
    const encoded = wanted.map(encodeURIComponent).join(',');
    let batch;
    try {
      batch = await withReadTimeout((signal) =>
        runtime.getCourseScenes({ id: stageId, ids: encoded }, { signal }),
      );
    } catch (error) {
      // A run needs to tell an outage from an omitted page without losing
      // successful chunks or earlier parts of this response.
      if (!(error instanceof RuntimeApiError)) {
        if (!onTransientFailure) throw error;
        onTransientFailure();
      } else if (error.status >= 500 || error.status === 408 || error.status === 429) {
        onTransientFailure?.();
      }
      return scenes;
    }
    if (!Array.isArray(batch?.scenes)) {
      onTransientFailure?.();
      return scenes;
    }
    scenes.push(...batch.scenes.map((scene) => scene.content as unknown as Scene));
    const remaining = batch.remaining ?? [];
    // Each part has to bring the end closer.
    if (remaining.length >= wanted.length) return scenes;
    wanted = remaining;
  }
  return scenes;
}

/**
 * Merge fetched scenes into the current scene list with a STABLE array
 * reference — the third of the three standard features (stable references): a pass
 * that changes nothing returns the SAME array object, so React consumers that
 * memoize on `scenes` do not re-render a deck the agent did not touch.
 *
 * Removed ids are dropped; fetched scenes replace by id; the result is sorted
 * by `order` exactly like the full document read. A fetched scene replaces the
 * local one outright, so the caller leaves out any scene with an unsaved edit
 * (see `useStageFreshnessSync` in `use-workbench-session.ts`).
 *
 * Returns `{scenes, changed}` where `changed` is `false` (and `scenes` the
 * input array) when nothing would be different.
 */
export function mergeFetchedScenes(input: {
  readonly current: readonly Scene[];
  readonly fetched: readonly Scene[];
  readonly removedIds: readonly string[];
}): { scenes: readonly Scene[]; changed: boolean } {
  const removedSet = new Set(input.removedIds);
  const fetchedById = new Map(input.fetched.map((s) => [s.id, s]));

  const merged: Scene[] = [];
  for (const scene of input.current) {
    if (removedSet.has(scene.id)) continue;
    merged.push(fetchedById.get(scene.id) ?? scene);
  }
  for (const scene of input.fetched) {
    if (removedSet.has(scene.id)) continue;
    if (!input.current.some((s) => s.id === scene.id)) merged.push(scene);
  }
  merged.sort((a, b) => a.order - b.order);

  if (merged.length !== input.current.length) return { scenes: merged, changed: true };
  for (let i = 0; i < merged.length; i += 1) {
    const before = input.current[i];
    const after = merged[i];
    if (before === after && before.id === after.id) continue;
    if (before.id !== after.id || before !== after) return { scenes: merged, changed: true };
  }
  return { scenes: input.current, changed: false };
}

/**
 * Fetched scenes as they go into a store whose own scene list has not been saved
 * yet: a scene it holds keeps its local position, and a scene new to it goes after
 * all of them.
 */
export function withLocalSceneOrder(current: readonly Scene[], fetched: readonly Scene[]): Scene[] {
  const orderById = new Map(current.map((scene) => [scene.id, scene.order]));
  let nextOrder = Math.max(0, ...current.map((scene) => scene.order));
  return fetched.map((scene) => {
    const order = orderById.get(scene.id) ?? ++nextOrder;
    return scene.order === order ? scene : { ...scene, order };
  });
}

/** True when every requested id has a matching entry — used by the tests. */
export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((id) => set.has(id));
}

/** Who teaches a course, as `GET /api/stages/:id/roster` answers it. */
export interface StageRoster {
  readonly agentIds?: readonly string[];
  readonly generatedAgentConfigs?: readonly GeneratedAgentConfig[];
}

/**
 * Fetch the course's roster. `null` when it could not be read (a 5xx, a
 * network error, a hung read aborted at the timeout, a malformed body): the
 * caller must not advance its baseline
 * past a roster it has not seen. A 404 -- a host without the route, or no
 * such course -- is an empty answer, which changes nothing.
 */
export async function fetchStageRoster(stageId: string): Promise<StageRoster | null> {
  try {
    return await withReadTimeout(async (signal) => {
      const response = await fetch(`/api/stages/${encodeURIComponent(stageId)}/roster`, {
        credentials: 'include',
        signal,
      });
      if (response.status === 404) return {};
      if (!response.ok) return null;
      const body = (await response.json()) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') return null;
      return {
        ...(Array.isArray(body.agentIds) ? { agentIds: body.agentIds as string[] } : {}),
        ...(Array.isArray(body.generatedAgentConfigs)
          ? { generatedAgentConfigs: body.generatedAgentConfigs as GeneratedAgentConfig[] }
          : {}),
      };
    });
  } catch {
    return null;
  }
}

/**
 * Whether the fetched roster differs from the one the classroom shows. An
 * absent roster on the server (a course from before rosters were stored) is
 * never a change: there is nothing to replace the shown one with. Likewise a
 * server roster without `agentIds` leaves the shown ones as they are, so they
 * are compared only when the server has them. Compared as JSON values: member
 * order and undefined-valued members do not count.
 */
export function stageRosterChanged(
  shown: { readonly agentIds?: readonly string[]; readonly generatedAgentConfigs?: unknown },
  fresh: StageRoster,
): boolean {
  if (!fresh.generatedAgentConfigs) return false;
  if (!sameJsonValue(shown.generatedAgentConfigs ?? [], fresh.generatedAgentConfigs)) return true;
  return fresh.agentIds !== undefined && !sameJsonValue(shown.agentIds ?? [], fresh.agentIds);
}

/**
 * Whether two rosters are the same, both sides read in full: an absent field
 * is an empty one. Same JSON-value comparison as {@link stageRosterChanged}.
 */
export function sameStageRoster(left: StageRoster, right: StageRoster): boolean {
  return (
    sameJsonValue(left.generatedAgentConfigs ?? [], right.generatedAgentConfigs ?? []) &&
    sameJsonValue(left.agentIds ?? [], right.agentIds ?? [])
  );
}

/** Deep equality of two JSON values, regardless of object member order. */
export function sameJsonValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => sameJsonValue(item, right[index]));
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const members = (value: object) =>
    Object.entries(value).filter(([, member]) => member !== undefined);
  const leftMembers = members(left);
  const rightRecord = right as Record<string, unknown>;
  if (leftMembers.length !== members(right).length) return false;
  return leftMembers.every(
    ([key, member]) =>
      Object.prototype.hasOwnProperty.call(right, key) && sameJsonValue(member, rightRecord[key]),
  );
}

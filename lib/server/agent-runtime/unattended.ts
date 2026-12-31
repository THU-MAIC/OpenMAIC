import type { ClaimedAgentSession } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';
import { enumerateAssetManifest } from '@openmaic/dsl';
import { collectAssetRefs } from '@/lib/export/html-asset-inventory';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import {
  assertCourseTaskAuthorized,
  courseTaskMediaAllowed,
  courseTaskScriptedAllowed,
} from '@/lib/server/sessions/course-task-policy';
import { CourseTaskError } from '@/lib/server/sessions/course-task-types';
import type { Scene } from '@/lib/types/stage';
import { resolveRunnerCapabilities } from './capability-tools';
import type { CourseDocument, CourseStore } from './course-tools';
import type { InteractiveRuntimeClient } from './interactive-runtime';
import { getSessionMaterialQueryable } from './session-materials';
import { getOwnerScopedDocumentStore } from './owner-scoped-documents';

const allowed = new Set([
  'read',
  'rename_stage',
  'read_stage',
  'grep_stage',
  'list_scenes',
  'list_course_issues',
  'edit_deck',
  'patch_stage',
  'generate_image',
  'generate_tts',
]);

function refuse(): never {
  throw new CourseTaskError('TASK_FORBIDDEN');
}

/** One lease, one preallocated document. Even the underlying owner store normally
 * permits by-id reads, so expose just the operations these tools use. */
export async function unattendedCourse(
  meta: ClaimedAgentSession,
  mutationFence: (tx: Queryable) => Promise<void>,
) {
  const { ownerId, stageId } = meta;
  const authorize = (tx?: Queryable) => assertCourseTaskAuthorized(meta, tx);
  await authorize();
  const [image, tts, interactive] = await Promise.all([
    courseTaskMediaAllowed(meta, 'image'),
    courseTaskMediaAllowed(meta, 'tts'),
    courseTaskScriptedAllowed(meta),
  ]);
  const permissions = { image, tts, interactive };
  const capabilities = await resolveRunnerCapabilities({
    ownerId,
    workspaceId: ownerId,
    unattended: permissions,
  });
  const check = async (tx?: Queryable) => {
    await authorize(tx);
    if (interactive && !(await courseTaskScriptedAllowed(meta))) refuse();
    if (image && !(await courseTaskMediaAllowed(meta, 'image'))) refuse();
    if (tts && !(await courseTaskMediaAllowed(meta, 'tts'))) refuse();
    if (tx) await mutationFence(tx);
  };
  const assets = new Map<string, string>();
  // A takeover can reuse only allocations committed to this course. Pending
  // ids are handed to this lease by the allocator, never by model arguments.
  const db = await getSessionMaterialQueryable();
  const { rows } = await db.query<{ id: string; kind: string }>(
    `SELECT e.id, e.meta->>'kind' AS kind FROM document_asset_refs r
     JOIN asset_entries e ON e.id = r.asset_id
     WHERE r.stage_id = $1 AND e.meta->>'stageId' = $1 AND e.principal = $2
       AND e.committed_at IS NOT NULL AND r.scope = 'scene'`,
    [stageId, assetPrincipalForOwner(ownerId).key],
  );
  for (const row of rows) assets.set(row.id, row.kind);

  // Check final values, including references assembled by JSON Pointer edits.
  // The regular tools own page validation. Scripts require isolated playback.
  function references(value: unknown, htmlOwner?: unknown, inWidgetConfig = false) {
    if (typeof value === 'string') {
      if (
        (inWidgetConfig && /^\s*\/\/\S/.test(value)) ||
        // A comparison like "x<a and y>b" has no link or event attributes.
        // Quoted attributes may themselves contain angle brackets.
        (/<a(?=[\s/>])/i.test(value) && /\b(?:href|on[a-z]+)\s*=/i.test(value)) ||
        /<(?:img|iframe|script|audio|video|object|embed|link|style)(?=[\s/>])/i.test(value) ||
        /\bast_[a-z0-9]+|(?:https?:\/\/|data:[^,\s]*,|blob:|file:\/|javascript:)|\/api\/|\burl\s*\(|!\[.*?\]\(/i.test(
          value,
        )
      )
        refuse();
      return;
    }
    if (!value || typeof value !== 'object') return;
    const type = (value as { type?: unknown }).type;
    for (const [key, child] of Object.entries(value)) {
      if (value === htmlOwner && key === 'html' && typeof child === 'string') {
        if (
          !interactive ||
          /\bast_[a-z0-9]+|\/api\//i.test(child) ||
          collectAssetRefs(child, { includeRelative: true }).length
        )
          refuse();
        continue;
      }
      if (key === 'src' && type === 'image' && image && assets.get(child) === 'image') continue;
      if (key === 'audioId' && type === 'speech' && tts && assets.get(child) === 'audio') continue;
      if (key === 'url' && child === '') continue;
      // Widget settings are structured data. Check their nested references below.
      if (
        key === 'widgetConfig' &&
        (value !== htmlOwner || !child || typeof child !== 'object' || Array.isArray(child))
      )
        refuse();
      if (
        [
          'pattern',
          'pointImages',
          'src',
          'href',
          'url',
          'link',
          'mediaRef',
          'poster',
          'audioId',
          'audioUrl',
          'stageId',
          'courseId',
          'sessionId',
          'projectV3',
          'videoManifest',
          'whiteboard',
          'script',
        ].includes(key)
      )
        refuse();
      references(child, htmlOwner, inWidgetConfig || key === 'widgetConfig');
    }
  }
  function inspect(scene: Scene) {
    const { stageId: target, ...page } = scene;
    if (
      target !== stageId ||
      scene.type === 'pbl' ||
      (scene.type === 'interactive' && !interactive)
    )
      refuse();
    references(page, scene.type === 'interactive' ? scene.content : undefined);
  }
  function inspectDocument(doc: CourseDocument) {
    if (doc.stage.id !== stageId) refuse();
    references(doc.stage);
    references(doc.outline);
    doc.scenes.forEach(inspect);
  }
  async function access(target: string) {
    if (target !== stageId) refuse();
    await check();
  }
  const documents = await getOwnerScopedDocumentStore(ownerId, check);
  const store: Pick<
    Required<CourseStore>,
    'loadDocument' | 'changeDocument' | 'mutateScene' | 'renameStage'
  > = {
    async loadDocument(target) {
      await access(target);
      const doc = await documents.loadDocument(target);
      if (!doc) refuse();
      inspectDocument(doc);
      return doc;
    },
    async renameStage(target, patch) {
      await access(target);
      references(patch);
      return documents.renameStage(target, patch);
    },
    async changeDocument(target, change) {
      await access(target);
      return documents.changeDocument(target, (doc) => {
        inspectDocument(doc);
        const next = change(doc);
        if (next) inspectDocument(next);
        return next;
      });
    },
    async mutateScene(target, id, mutate, after, options) {
      await access(target);
      return documents.mutateScene(
        target,
        id,
        (current) => {
          if (current) inspect(current);
          const next = mutate(current);
          if (next) inspect(next);
          return next;
        },
        after,
        options,
      );
    },
  };
  // Check the persisted resources before a replacement worker replays history.
  if (meta.claimReason === 'orphaned') await store.loadDocument(stageId);
  return {
    capabilities,
    permissions,
    check,
    store: store as CourseStore,
    allowed: (name: string) => allowed.has(name),
    async beforeTool(name: string, args: Record<string, unknown>) {
      if (
        !allowed.has(name) ||
        (name !== 'read' && args.stageId !== stageId) ||
        (name === 'edit_deck' && args.type === 'pbl')
      )
        refuse();
      await check();
    },
    guardRuntime(
      client: InteractiveRuntimeClient | undefined,
    ): InteractiveRuntimeClient | undefined {
      return (
        client &&
        (async (scene, stage, signal) => {
          await access(stage.id);
          inspect(scene);
          return client(scene, stage, signal);
        })
      );
    },
    media(kind: 'image' | 'audio') {
      return {
        fence: check,
        afterPut: async (tx: Queryable, id: string) => {
          await check(tx);
          assets.set(id, kind);
        },
      };
    },
    async receipt() {
      const doc = await store.loadDocument(stageId);
      if (!doc?.scenes.length) throw new CourseTaskError('COURSE_TASK_INCOMPLETE');
      // The owner store records completion on both the outline and stage metadata.
      await documents.editDocument(stageId, {
        scenes: [],
        moved: [],
        removed: [],
        outline: { generationComplete: true },
      });
      const pages = doc.scenes;
      const lines = pages
        .flatMap((page) => page.actions ?? [])
        .filter((action) => action.type === 'speech');
      const images = new Set(
        enumerateAssetManifest(doc)
          .entries.filter((e) => e.kind === 'image')
          .map((e) => e.ref),
      );
      return {
        total: pages.length,
        summary: {
          slides: pages.filter((p) => p.type === 'slide').length,
          quizzes: pages.filter((p) => p.type === 'quiz').length,
          interactive: pages.filter((p) => p.type === 'interactive').length,
          images: images.size,
          speech: lines.length,
          voiced: lines.filter((line) => line.audioId).length,
          imageEnabled: capabilities.isAvailable('image'),
          ttsEnabled: capabilities.isAvailable('tts'),
        },
      };
    },
  };
}

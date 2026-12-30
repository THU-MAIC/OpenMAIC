import { enumerateAssetManifest } from '@openmaic/dsl';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import { getSessionMaterialQueryable } from './session-materials';
import type { ClaimedAgentSession } from '@openmaic/storage';
import { COURSE_IMAGE_TYPES, type CourseTaskMedia } from './course-task-media';
import type { AppDocument } from '@/lib/document-store/persistence-types';
import { CourseTaskError } from '@/lib/server/sessions/course-task-types';
import type { Scene } from '@/lib/types/stage';
import { validateSlideCanvas } from './course-edit/element-schema';
import { pageContentGaps } from './course-edit/page-content-gaps';
import { validationError } from './dsl-tools';
import type { CourseStore } from './course-tools';
import type { OwnerScopedDocumentStore } from './owner-scoped-documents';
import { assertCourseTaskWidget } from './course-task-widget';

export interface CourseTaskScope {
  meta: ClaimedAgentSession;
  documents: OwnerScopedDocumentStore;
  media: CourseTaskMedia;
  writes: { recorded: boolean; pending: boolean };
  authorize(): Promise<void>;
  signal: AbortSignal;
  onRefusal(error: unknown): void;
}

export function forbidden(): never {
  throw new CourseTaskError('TASK_FORBIDDEN');
}

// Check the resulting values, including those assembled by JSON pointer edits.
// HTML in rich text also goes through the ordinary document sanitizer.
type Assets = ReadonlyMap<string, 'image' | 'audio'>;
function checkReferences(value: unknown, assets: Assets) {
  if (typeof value === 'string') {
    if (
      /\bast_[a-z0-9]+|\b(?:https?:\/\/|data:[^,\s]*,|blob:|file:\/|javascript:)|\/api\/|\burl\s*\(|<(?:a|img|iframe|script|audio|video|object|embed|link|style)(?=[\s\/>])|!\[.*?\]\(/i.test(
        value,
      )
    )
      forbidden();
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (
        key === 'src' &&
        (value as { type?: string }).type === 'image' &&
        typeof child === 'string' &&
        assets.get(child) === 'image'
      )
        continue;
      if (
        key === 'audioId' &&
        (value as { type?: string }).type === 'speech' &&
        typeof child === 'string' &&
        assets.get(child) === 'audio'
      )
        continue;
      if (key === 'url' && child === '') continue;
      if (
        /color$|^fill$|^stroke$/i.test(key) &&
        typeof child === 'string' &&
        !/^(?:#[a-f0-9]{3,8}|[a-z]+|(?:rgb|hsl)a?\([0-9.,% /+-]+\))?$/i.test(child)
      )
        forbidden();
      if (
        [
          'pattern',
          'link',
          'href',
          'src',
          'audioId',
          'audioUrl',
          'mediaRef',
          'poster',
          'script',
          'url',
          'stageId',
          'courseId',
          'sessionId',
        ].includes(key)
      )
        forbidden();
      checkReferences(child, assets);
    }
  }
}

function checkScene(scene: Scene, stageId: string, assets: Assets) {
  if (
    scene.stageId !== stageId ||
    scene.type === 'pbl' ||
    scene.multiAgent ||
    scene.whiteboards?.length ||
    validationError(scene) ||
    pageContentGaps(scene).length
  )
    forbidden();
  const { stageId: _stage, ...rest } = scene;
  checkReferences(rest, assets);
  if (scene.type === 'interactive') assertCourseTaskWidget(scene.content);
  if (scene.type === 'slide') {
    const { canvas } = scene.content;
    if (
      !canvas.elements.length ||
      validateSlideCanvas(canvas).length ||
      canvas.elements.some((el) => el.type === 'video' || el.type === 'audio')
    )
      forbidden();
  }
  for (const action of scene.actions ?? []) {
    if (action.type === 'speech') {
      if (!action.text?.trim()) forbidden();
    } else if (
      (action.type !== 'spotlight' && action.type !== 'laser') ||
      scene.type !== 'slide' ||
      !scene.content.canvas.elements.some((el) => el.id === action.elementId)
    )
      forbidden();
  }
}

/** Only the three operations used by the selected DSL tools exist at runtime.
 * The owner-bound store also has capability-by-id reads, listings, creation and
 * deletion. Never forward properties or hand that store to the tool builder. */
export function courseTaskStore({
  meta: { stageId, ownerId },
  documents,
  media,
  writes,
  authorize,
  onRefusal,
}: CourseTaskScope) {
  const assets = new Map<string, 'image' | 'audio'>();
  // On takeover, only references already attached to this
  // course can be reused. A pending allocation by another claim never counts.
  async function recoverAssets(course: AppDocument) {
    assets.clear();
    const entries = enumerateAssetManifest(course).entries;
    if (!entries.length) return;
    if (entries.some(({ kind }) => kind !== 'image' && kind !== 'audio')) forbidden();
    const db = await getSessionMaterialQueryable();
    const { rows } = await db.query<{ id: string; kind: 'image' | 'audio' }>(
      `SELECT DISTINCT e.id, e.meta->>'kind' AS kind
         FROM document_asset_refs r JOIN asset_entries e ON r.asset_id=e.id
        WHERE r.stage_id=$1 AND r.scope='scene' AND e.principal=$2
          AND e.committed_at IS NOT NULL AND e.meta->>'stageId'=$1
          AND ((e.meta->>'kind'='image' AND e.mime = ANY($3::text[]))
            OR (e.meta->>'kind'='audio' AND e.mime LIKE 'audio/%'))`,
      [stageId, assetPrincipalForOwner(ownerId).key, COURSE_IMAGE_TYPES],
    );
    const existing = new Map(rows.map((row) => [row.id, row.kind]));
    for (const { kind, ref } of entries) {
      if ((kind !== 'image' && kind !== 'audio') || existing.get(ref) !== kind) forbidden();
      assets.set(ref, kind);
    }
    for (const kind of new Set(assets.values()))
      await media.check(kind === 'audio' ? 'tts' : 'image');
  }
  const currentAssets = () => new Map([...assets, ...media.generated]);

  function validate(course: AppDocument) {
    if (
      course.stage.id !== stageId ||
      course.stage.whiteboard?.length ||
      course.stage.videoManifest
    )
      forbidden();
    const allowed = currentAssets();
    for (const [index, scene] of course.scenes.entries()) {
      if (scene.order !== index + 1) forbidden();
      checkScene(scene, stageId, allowed);
    }
  }
  // Some shared tools turn persistence failures into model-visible diagnostics.
  // Preserve a denial even if the tool would have allowed a retry.
  async function guarded<T>(target: string, operation: () => Promise<T>) {
    try {
      if (target !== stageId) forbidden();
      await authorize();
      const result = await operation();
      await authorize();
      return result;
    } catch (error) {
      onRefusal(error);
      throw error;
    }
  }
  const scoped: Pick<OwnerScopedDocumentStore, 'loadDocument' | 'changeDocument' | 'mutateScene'> =
    {
      loadDocument(target) {
        return guarded(target, async () => {
          const doc = await documents.loadDocument(stageId);
          if (!doc) forbidden();
          await recoverAssets(doc);
          validate(doc);
          // Do not expose author profiles, roster, uploads or the original prompt.
          return {
            stage: { id: stageId, name: '', createdAt: 0, updatedAt: 0 },
            scenes: doc.scenes,
          };
        });
      },
      changeDocument(target, change) {
        return guarded(target, () =>
          documents.changeDocument(stageId, (latest) => {
            validate(latest);
            const next = change(latest);
            if (next) {
              validate(next);
              writes.pending = true;
            }
            return next;
          }),
        );
      },
      mutateScene(target, id, change) {
        return guarded(target, () =>
          documents.mutateScene(
            stageId,
            id,
            (latest) => {
              if (latest) checkScene(latest, stageId, currentAssets());
              const next = change(latest);
              if (next) {
                if (next.id !== id) forbidden();
                checkScene(next, stageId, currentAssets());
                writes.pending = true;
              }
              return next;
            },
            undefined,
            { bringCurrent: true },
          ),
        );
      },
    };
  return { store: scoped as CourseStore, validate };
}

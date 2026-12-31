import { enumerateAssetManifest, isActionType } from '@openmaic/dsl';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import { getSessionMaterialQueryable } from './session-materials';
import type { ClaimedAgentSession } from '@openmaic/storage';
import { COURSE_IMAGE_TYPES, type CourseTaskMedia } from './course-task-media';
import type { AppDocument } from '@/lib/document-store/persistence-types';
import { CourseTaskError } from '@/lib/server/sessions/course-task-types';
import type { Scene } from '@/lib/types/stage';
import { validateSlideCanvas } from './course-edit/element-schema';
import { pageContentGaps } from './course-edit/page-content-gaps';
import { resolveCoursePath, validationError } from './dsl-tools';
import type { CourseStore } from './course-tools';
import type { OwnerScopedDocumentStore } from './owner-scoped-documents';
import { containsReadSceneMediaPlaceholder } from './course-edit/media-byte-omission';
import {
  createInteractiveRuntimeClient,
  type InteractiveRuntimeClient,
} from './interactive-runtime';
import { checkScriptedHtml } from './course-task-scripted';

export interface DraftWrite {
  op: string;
  sceneId?: string;
  order?: number;
  change?: unknown;
}

export interface CourseTaskScope {
  meta: ClaimedAgentSession;
  documents: OwnerScopedDocumentStore;
  media: CourseTaskMedia;
  scripted: boolean;
  writes: { recorded: boolean; pending: boolean; scene?: Scene };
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
// Only content.html on an opted-in interactive page has its own parser.
// All other fields (including action payloads) keep the normal restrictions.
function checkReferences(value: unknown, assets: Assets, interactiveContent?: unknown) {
  if (typeof value === 'string') {
    if (
      /<[^<>]*\son[a-z]+\s*=/i.test(value) ||
      /\bast_[a-z0-9]+|\b(?:https?:\/\/|data:[^,\s]*,|blob:|file:\/|javascript:)|\/api\/|\burl\s*\(|<(?:a|img|iframe|script|audio|video|object|embed|link|style)(?=[\s\/>])|!\[.*?\]\(/i.test(
        value,
      )
    )
      forbidden();
  } else if (value && typeof value === 'object') {
    const type = (value as { type?: unknown }).type;
    if (type === 'video' || type === 'audio' || type === 'pbl') forbidden();
    for (const [key, child] of Object.entries(value)) {
      if (value === interactiveContent && key === 'html' && typeof child === 'string') continue;
      if (
        key === 'src' &&
        type === 'image' &&
        typeof child === 'string' &&
        assets.get(child) === 'image'
      )
        continue;
      if (
        key === 'audioId' &&
        type === 'speech' &&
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
          'widgetConfig',
          'widgetType',
        ].includes(key)
      )
        forbidden();
      checkReferences(child, assets, interactiveContent);
    }
  }
}

// Only raised by validation of a proposed change, before any write. The
// same defect on a stored page or during settlement is always fatal.
export class InvalidDraft extends Error {
  constructor(
    readonly issue:
      | 'action-target'
      | 'interactive-script-format'
      | 'interactive-runtime'
      | 'incomplete-page'
      | 'invalid-insert-payload',
  ) {
    super(issue);
  }
}

export const widgetActions = new Set([
  'widget_highlight',
  'widget_annotation',
  'widget_reveal',
  'widget_setState',
]);
function checkScene(
  scene: Scene,
  stageId: string,
  assets: Assets,
  scripted: boolean,
  draft = false,
) {
  if (
    scene.stageId !== stageId ||
    scene.type === 'pbl' ||
    (scene.type === 'interactive' && !scripted) ||
    scene.multiAgent ||
    scene.whiteboards?.length ||
    validationError(scene)
  )
    forbidden();
  const { stageId: _stage, ...rest } = scene;
  checkReferences(
    rest,
    assets,
    scripted && scene.type === 'interactive' ? scene.content : undefined,
  );
  let issue: InvalidDraft['issue'] | undefined;
  if (pageContentGaps(scene).length) issue = 'incomplete-page';
  if (scene.type === 'interactive') issue = checkScriptedHtml(scene.content.html);
  if (scene.type === 'slide') {
    const { canvas } = scene.content;
    if (!canvas.elements.length || validateSlideCanvas(canvas).length)
      issue = 'invalid-insert-payload';
  }
  for (const action of scene.actions ?? []) {
    if (action.type === 'speech') {
      if (!action.text?.trim()) issue = 'incomplete-page';
    } else if (scripted && scene.type === 'interactive' && widgetActions.has(action.type)) {
      continue;
    } else if (scene.type === 'slide' && (action.type === 'spotlight' || action.type === 'laser')) {
      if (!scene.content.canvas.elements.some((el) => el.id === action.elementId))
        issue = 'action-target';
    } else forbidden();
  }
  if (issue) {
    if (draft) throw new InvalidDraft(issue);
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
  scripted,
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

  function checkInput(input: Record<string, unknown>) {
    const { stageId: target, ops, ...rest } = input;
    // The required-field check in preflight diagnoses omissions. An explicit
    // target must always match, even when another field is malformed.
    if (
      (Object.hasOwn(input, 'stageId') && target !== stageId) ||
      containsReadSceneMediaPlaceholder(input)
    )
      forbidden();
    const allowed = currentAssets();
    const interactive = rest.type === 'interactive';
    if (interactive && !scripted) forbidden();
    checkReferences(rest, allowed, interactive ? rest.content : undefined);
    let unknownAction: string | undefined;
    function checkAction(type: unknown, path: string) {
      if (!isActionType(type)) {
        unknownAction ??= path;
        return;
      }
      if (type === 'speech') return;
      // The shared insert defaults to a slide. Patches check the actual page at write time.
      if ((type === 'spotlight' || type === 'laser') && (rest.type ?? 'slide') === 'slide') return;
      if (scripted && (interactive || ops) && widgetActions.has(type)) return;
      forbidden();
    }
    if (Array.isArray(rest.actions))
      rest.actions.forEach((action, index) => checkAction(action?.type, `actions/${index}/type`));
    // Check full replacements even if a sibling's error prevents dispatch.
    // Substring edits are also checked on the final composed scene.
    if (!Array.isArray(ops)) {
      checkReferences(ops, allowed);
      return unknownAction;
    }
    for (const [index, op] of ops.entries()) {
      if (!op || typeof op.path !== 'string') {
        checkReferences(op, allowed);
        continue;
      }
      const { path, value, ...other } = op;
      // Anchors may contain script or style tags. They are fragments, so
      // validate the assembled document before rendering and persistence.
      if (
        scripted &&
        path === '/content/html' &&
        value === undefined &&
        (other.op === 'str_replace' || other.op === undefined) &&
        typeof other.oldText === 'string' &&
        typeof other.newText === 'string'
      ) {
        const { oldText: _old, newText: _new, ...options } = other;
        checkReferences(options, allowed);
        continue;
      }
      checkReferences(other, allowed);
      checkReferences(path, allowed);
      if (
        /\/(?:widgetType|widgetConfig|href|url|script|stageId|courseId|sessionId|pattern)(?:\/|$)/.test(
          path,
        )
      )
        forbidden();
      if (path === '/content/html') {
        if (!scripted || typeof value !== 'string') forbidden();
        checkScriptedHtml(value);
        continue;
      }
      if (value !== undefined) {
        const field = `ops/${index}/value`;
        if (path === '/actions' && Array.isArray(value))
          value.forEach((action, i) => checkAction(action?.type, `${field}/${i}/type`));
        if (/^\/actions\/([0-9]+|-)$/.test(path)) checkAction(value?.type, field + '/type');
        if (/^\/actions\/[0-9]+\/type$/.test(path)) checkAction(value, field);
      }
      // A scalar src patch carries no parent element. The final scene must
      // still bind this exact, authorized image to an image element.
      if (/^\/content\/(canvas\/)?elements\/[0-9]+\/src$/.test(path) && value !== undefined) {
        if (typeof value !== 'string' || allowed.get(value) !== 'image') forbidden();
        continue;
      }
      checkReferences(value, allowed);
    }
    return unknownAction;
  }

  // Match retries to the last validated page, even if a later insert shifts its order.
  let scenes: Scene[] = [];
  function draftWrite(
    name: string,
    args: Record<string, unknown>,
    skippedInserts = 0,
  ): DraftWrite | undefined {
    if (name === 'edit_deck' && (!args.op || args.op === 'insert')) {
      const end = scenes.length + skippedInserts + 1;
      const at =
        typeof args.atOrder === 'number' && Number.isInteger(args.atOrder) && args.atOrder > 0
          ? Math.min(args.atOrder, end)
          : end;
      return { op: 'insert', order: at };
    }
    if (name !== 'generate_tts' && name !== 'patch_stage' && name !== 'edit_deck') return;
    const op = name === 'edit_deck' ? String(args.op) : name;
    if (op === 'reorder') return { op };
    if (name === 'patch_stage') {
      const path = typeof args.target === 'string' && resolveCoursePath({ scenes }, args.target);
      const page = path && typeof path === 'object' && 'scene' in path ? path.scene : undefined;
      // A numeric target following a skipped insert can name a page that
      // does not exist yet. Never bind it to the page currently at that order.
      const order = skippedInserts && /^\/scenes\/([1-9]\d*)$/.exec(String(args.target));
      if (order) return { op, order: Number(order[1]) };
      return { op, sceneId: page?.id, order: page?.order, change: args.ops };
    }
    if (skippedInserts && !args.sceneId && typeof args.order === 'number')
      return { op, order: args.order };
    const page = scenes.find((s) =>
      args.sceneId ? s.id === args.sceneId : s.order === args.order,
    );
    return {
      op,
      sceneId: page?.id,
      order: page?.order,
      change: name === 'generate_tts' ? (args.force ?? false) : args.title,
    };
  }

  function validate(course: AppDocument, draft = false) {
    if (
      course.stage.id !== stageId ||
      course.stage.whiteboard?.length ||
      course.stage.videoManifest
    )
      forbidden();
    const allowed = currentAssets();
    for (const [index, scene] of course.scenes.entries()) {
      if (scene.order !== index + 1) forbidden();
      checkScene(scene, stageId, allowed, scripted, draft);
    }
    scenes = course.scenes;
  }
  // The workbench normally saves a broken activity with feedback. For
  // unattended writes, remember a failed check until the persistence fence,
  // even if the shared tool has translated an exception into feedback.
  const render = scripted && createInteractiveRuntimeClient(ownerId);
  let renderFailure: unknown;
  const checkInteractiveRuntime: InteractiveRuntimeClient | undefined = render
    ? async (scene, _stage, signal) => {
        // The shared deadline can stop awaiting this client. Keep the write
        // closed until a positive result, including on a late response.
        renderFailure = new CourseTaskError('COURSE_TASK_FAILED');
        try {
          await authorize();
          signal.throwIfAborted();
          checkScene(scene, stageId, currentAssets(), scripted, true);
          // The render API needs a nonempty name. Do not forward owner metadata.
          const errors = await render(scene, { id: stageId, name: 'Course' }, signal);
          signal.throwIfAborted();
          renderFailure = errors.length ? new InvalidDraft('interactive-runtime') : undefined;
          return [];
        } catch (error) {
          renderFailure =
            error instanceof InvalidDraft || error instanceof CourseTaskError
              ? error
              : new CourseTaskError('COURSE_TASK_FAILED');
          return [];
        }
      }
    : undefined;

  // Some shared tools turn persistence failures into model-visible diagnostics.
  // Preserve a denial even if the tool would have allowed a retry.
  async function guarded<T>(target: string, operation: () => Promise<T>) {
    try {
      if (target !== stageId) forbidden();
      await authorize();
      if (renderFailure) {
        const error = renderFailure;
        renderFailure = undefined;
        throw error;
      }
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
              validate(next, true);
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
              if (latest) checkScene(latest, stageId, currentAssets(), scripted);
              const next = change(latest);
              if (next) {
                if (next.id !== id) forbidden();
                checkScene(next, stageId, currentAssets(), scripted, true);
                writes.scene = structuredClone(next);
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
  return {
    store: scoped as CourseStore,
    validate,
    checkInput,
    draftWrite,
    checkInteractiveRuntime,
  };
}

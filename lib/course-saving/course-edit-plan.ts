/**
 * What separates the course in this tab from the course on the server, as one
 * edit of the Runtime (`POST /v1/courses/{id}/edit`).
 *
 * The tab keeps a copy of what it last knew the server to hold. An edit names
 * only what differs from that copy: of a page, the fields. So what others wrote
 * elsewhere stays, and a page the tab has never held is not removed.
 */
import type { SceneOutline } from '@/lib/types/generation';
import type { Scene, Stage } from '@/lib/types/stage';
import { changedPageFields } from '@/lib/edit/scene-echo';
import { sameField } from '@/lib/edit/course-timeline';
import { pblSceneAsPersisted } from '@/lib/pbl/v2/runtime/persisted-scene';
import type { EditCourseBody } from '@/runtime/contract/generated/sdk';

export interface CourseOutlineState {
  readonly outlines: readonly SceneOutline[];
  readonly generationComplete?: boolean;
}

export interface CourseContent {
  readonly stage: Stage;
  readonly scenes: readonly Scene[];
  readonly outline?: CourseOutlineState;
}

/** What this tab last knew the server to hold. */
export interface CourseCopy {
  readonly pages: Map<string, Scene>;
  stage: Stage;
  outline: CourseOutlineState | undefined;
}

/** What the user touched since the last save. */
export interface CourseChanges {
  readonly pages: ReadonlySet<string>;
  /** Pages were added, removed or put in another order. */
  readonly structure: boolean;
  readonly stage: boolean;
  readonly outline: boolean;
}

export interface CourseEditPlan {
  readonly body: EditCourseBody;
  /** The pages written, as the tab holds them. */
  readonly written: readonly Scene[];
  readonly stage?: Stage;
  readonly outline?: CourseOutlineState;
}

/** Set by the server, or saved on their own (the name, `renameCourse`). */
const FIXED_STAGE_FIELDS = new Set(['id', 'name', 'createdAt', 'updatedAt']);

/** The fields that differ; one that is gone is null. */
function changedFields(
  from: object | undefined,
  to: object,
  fixed: ReadonlySet<string> = new Set(),
  pending?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const before = (from ?? {}) as Record<string, unknown>;
  const after = to as Record<string, unknown>;
  const names = [
    ...new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(pending ?? {})]),
  ];
  const changed = names.filter(
    (name) =>
      !fixed.has(name) &&
      (Object.hasOwn(pending ?? {}, name) || !sameField(before[name], after[name])),
  );
  if (changed.length === 0) return undefined;
  return Object.fromEntries(changed.map((name) => [name, after[name] ?? null]));
}

const outlineStateOf = (outline: CourseOutlineState | undefined) =>
  outline && {
    outlines: outline.outlines,
    generationComplete: !!outline.generationComplete,
  };

export function copyOf({ stage, scenes, outline }: CourseContent): CourseCopy {
  return {
    pages: new Map(scenes.map((scene) => [scene.id, scene])),
    stage,
    outline: outlineStateOf(outline),
  };
}

/** The order of each page, no two alike: pages of an old course may share one. */
function distinctOrders(scenes: readonly Pick<Scene, 'id' | 'order'>[]): Map<string, number> {
  let last = -Infinity;
  const sorted = [...scenes].sort((a, b) => a.order - b.order);
  return new Map(
    sorted.map((scene) => {
      last = scene.order > last ? scene.order : last + 1;
      return [scene.id, last];
    }),
  );
}

/** The edit that brings the server to `content`, or null when nothing differs. */
export function planCourseEdit(
  copy: CourseCopy,
  content: CourseContent,
  changes: CourseChanges,
  pending?: EditCourseBody,
): CourseEditPlan | null {
  const now = Date.now();
  // An unload can arrive before OR after the outstanding edit. Restate its
  // fields using current values, even those undone back to the known copy.
  const prior = new Map(pending?.scenes?.map((page) => [page.id, page]));
  const priorMoves = new Set(pending?.moved?.map((page) => page.id));
  const priorRemovals = new Set(pending?.removed);
  const structural =
    changes.structure ||
    priorMoves.size > 0 ||
    priorRemovals.size > 0 ||
    !!pending?.scenes?.some((page) => !page.changed || page.changed.includes('order'));
  // Pages sharing a place on the server are set apart when one is written, or the
  // server would put the others last. Only a tab that changed the order says more.
  const orders = distinctOrders(
    structural
      ? content.scenes
      : content.scenes.map(({ id, order }) => ({ id, order: copy.pages.get(id)?.order ?? order })),
  );
  const scenes: NonNullable<EditCourseBody['scenes']> = [];
  const moved: NonNullable<EditCourseBody['moved']> = [];
  const written: Scene[] = [];

  for (const scene of content.scenes) {
    const known = copy.pages.get(scene.id);
    const order = orders.get(scene.id)!;
    const earlier = prior.get(scene.id);
    const isMoved =
      known?.order !== order || priorMoves.has(scene.id) || earlier?.changed?.includes('order');
    const isWritable =
      changes.structure || changes.pages.has(scene.id) || !!earlier || priorRemovals.has(scene.id);
    const changed = isWritable && known ? changedPageFields(known, scene) : [];
    for (const key of earlier?.changed ?? []) {
      if (key !== 'order' && !changed.includes(key)) changed.push(key);
    }
    const replace = !known || priorRemovals.has(scene.id) || (earlier && !earlier.changed);
    if (isWritable && (replace || changed.length > 0)) {
      const page = {
        // The learner's part of a project is stored apart from the course.
        ...pblSceneAsPersisted(scene),
        stageId: content.stage.id,
        order,
        createdAt: scene.createdAt || now,
        updatedAt: scene.updatedAt || now,
      };
      written.push(page);
      scenes.push({
        id: scene.id,
        content: page as never,
        ...(!replace ? { changed: isMoved ? [...changed, 'order'] : changed } : {}),
      });
    } else if (known && isMoved) {
      moved.push({ id: scene.id, order });
    }
  }
  if (!structural && scenes.length === 0) moved.length = 0;
  const present = new Set(content.scenes.map((scene) => scene.id));
  const removed = structural
    ? [...new Set([...copy.pages.keys(), ...prior.keys(), ...priorRemovals])].filter(
        (id) => !present.has(id),
      )
    : [];
  const stage =
    changes.stage || pending?.stage
      ? changedFields(copy.stage, content.stage, FIXED_STAGE_FIELDS, pending?.stage)
      : undefined;
  const outlineState =
    changes.outline || pending?.outline ? outlineStateOf(content.outline) : undefined;
  const outline =
    outlineState && changedFields(copy.outline, outlineState, undefined, pending?.outline);
  if (scenes.length + moved.length + removed.length === 0 && !stage && !outline) return null;
  return {
    body: {
      ...(scenes.length > 0 ? { scenes } : {}),
      ...(moved.length > 0 ? { moved } : {}),
      ...(removed.length > 0 ? { removed } : {}),
      ...(stage ? { stage } : {}),
      ...(outline ? { outline } : {}),
    },
    written,
    ...(stage ? { stage: content.stage } : {}),
    ...(outline ? { outline: outlineState } : {}),
  };
}

/** The server applied the edit. */
export function recordAppliedEdit(copy: CourseCopy, plan: CourseEditPlan): void {
  const { scenes = [], moved = [], removed = [] } = plan.body;
  const orderKept = new Set(
    scenes.filter(({ changed }) => changed && !changed.includes('order')).map(({ id }) => id),
  );
  for (const scene of plan.written) {
    // Another tab may have moved the page while this edit was on its way.
    const known = orderKept.has(scene.id) ? copy.pages.get(scene.id) : undefined;
    copy.pages.set(scene.id, known ? { ...scene, order: known.order } : scene);
  }
  for (const { id, order } of moved) {
    const known = copy.pages.get(id);
    if (known) copy.pages.set(id, { ...known, order });
  }
  for (const id of removed) copy.pages.delete(id);
  if (plan.stage) copy.stage = plan.stage;
  if (plan.outline) copy.outline = plan.outline;
}

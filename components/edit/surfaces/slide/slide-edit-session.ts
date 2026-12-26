/**
 * Which slide the editor canvas is on, and the one path its edits take to the
 * stage store.
 *
 * The stage store is the only copy of the content: every operation reads it
 * first, so a change that reached the store from elsewhere (an agent, another
 * surface) is built on rather than overwritten. Undo and redo live on the course
 * timeline (`lib/edit/course-timeline.ts`).
 */

import { create } from 'zustand';
import {
  applyEditorTransaction,
  type EditorOperation,
  type EditorTransaction,
} from '@openmaic/editor/core';
import { prepareLayout, resolveLayout } from '@/lib/edit/slide-text-layout';
import { type TimelineEntry, useCourseTimeline } from '@/lib/edit/course-timeline';
import { commitCourseEdit } from '@/lib/edit/course-edit';
import { commitSlideEdit, deriveSlideEditOperations } from '@/lib/edit/scene-edit-bridge';
import { migrateSlideContent } from '@/lib/edit/slide-schema';
import { pendingLayoutWindow, trackPendingLayout, useStageStore } from '@/lib/store/stage';
import type { SlideContent } from '@/lib/types/stage';

interface SlideEditSessionState {
  sceneId: string | null;

  /** Point the session at a scene. */
  seed: (sceneId: string) => void;
  /** Apply one canonical op (numeric inspectors, future affordances). */
  applyOp: (op: EditorOperation) => void;
  /** Apply a fully described editor transaction to the canonical document. */
  applyTransaction: (transaction: EditorTransaction) => void;
  /** Apply only while the transaction still belongs to the captured scene. */
  applyTransactionForScene: (sceneId: string, transaction: EditorTransaction) => void;
  /**
   * Fold a renderer-committed snapshot in, and save it. `sceneId`: the scene `next`
   * was built from.
   */
  commitContent: (sceneId: string, next: SlideContent) => void;
  /** Tear the session down on exit from edit mode. */
  end: () => void;
}

const AUTO_SIZE_FIELDS: ReadonlySet<string> = new Set(['width', 'height']);
const TEXT_EDIT_FIELDS: ReadonlySet<string> = new Set([
  'content',
  'text',
  'data',
  'width',
  'height',
]);
const TEXT_OPERATIONS: ReadonlySet<string> = new Set([
  'text.updateContent',
  'shape.updateTextContent',
  'table.updateCell',
]);

function canonicalContent(sceneId: string): SlideContent | null {
  const scene = useStageStore.getState().scenes.find((candidate) => candidate.id === sceneId);
  return scene?.type === 'slide' ? migrateSlideContent(scene.content as SlideContent) : null;
}

function writeContent(sceneId: string, next: SlideContent): void {
  useStageStore.getState().updateScene(sceneId, { content: next });
}

/** The burst a commit belongs to: one text element's content, edited in one go. */
function textBurstOf(
  sceneId: string,
  previous: SlideContent,
  next: SlideContent,
): string | undefined {
  const operations = deriveSlideEditOperations(previous, next);
  const [first] = operations;
  if (operations.length !== 1 || first.type !== 'element.update') return undefined;
  const keys = Object.keys(first.patch);
  if (!keys.every((key) => TEXT_EDIT_FIELDS.has(key))) return undefined;
  if (keys.every((key) => AUTO_SIZE_FIELDS.has(key))) return undefined;
  return `text:${sceneId}:${first.elementId}`;
}

function transactionTextBurst(sceneId: string, transaction: EditorTransaction): string | undefined {
  const ids = new Set(
    transaction.operations.map((operation) =>
      TEXT_OPERATIONS.has(operation.type) && 'elementId' in operation ? operation.elementId : null,
    ),
  );
  const [id] = ids;
  return ids.size === 1 && id ? `text:${sceneId}:${id}` : undefined;
}

// A later move or an edit to another label stores whole slide snapshots.
// Carry geometry through both sides of those steps without moving the edit
// that owns it or replacing newer content, coordinates or permissions.
function mergeMeasurement(
  content: SlideContent,
  canvas: SlideContent['canvas'],
  ids: Set<string>,
): SlideContent {
  const measured = new Map(canvas.elements.filter((e) => ids.has(e.id)).map((e) => [e.id, e]));
  const elements = content.canvas.elements.map((el) => {
    const result = measured.get(el.id);
    if (!result || (result.type !== 'text' && result.type !== 'shape') || el.type !== result.type)
      return el;
    const next = { ...el };
    if (next.type === 'text' && next.autoHeight) next.height = result.height;
    if (result.textOverflow) next.textOverflow = result.textOverflow;
    return next;
  });
  return { ...content, canvas: { ...content.canvas, elements } };
}

function amendHistory(
  past: readonly TimelineEntry[],
  start: number,
  sceneId: string,
  merge: (content: SlideContent) => SlideContent,
) {
  return past.map((entry, index) => {
    const change = entry.scenes[sceneId];
    if (index < start || !change?.after?.content) return entry;
    const before =
      index > start && change.before?.content
        ? { ...change.before, content: merge(change.before.content as SlideContent) }
        : change.before;
    const after = { ...change.after, content: merge(change.after.content as SlideContent) };
    return { ...entry, scenes: { ...entry.scenes, [sceneId]: { before, after } } };
  });
}

export const useSlideEditSession = create<SlideEditSessionState>((set, get) => {
  const jobs = new Map<AbortController, Set<string>>();
  let current: (() => boolean) | undefined;
  const cancel = () => {
    for (const controller of jobs.keys()) controller.abort();
    jobs.clear();
    current = undefined;
  };
  function follow(stageId: string, sceneId: string, edited: SlideContent) {
    const open = pendingLayoutWindow(stageId, sceneId);
    // A later title or action step can be on top without replacing the
    // canonical slide. Check the originating entry by ID at completion.
    current = () =>
      open() &&
      get().sceneId === sceneId &&
      useStageStore.getState().currentSceneId === sceneId &&
      useStageStore.getState().stage?.id === stageId &&
      canonicalContent(sceneId) === edited;
  }
  function commit(
    sceneId: string,
    content: SlideContent,
    next: SlideContent,
    operations: readonly EditorOperation[],
    coalesceKey?: string,
  ) {
    const { slide, targets } = prepareLayout(content.canvas, next.canvas, operations);
    const edited = { ...next, canvas: slide };
    if (JSON.stringify(content) === JSON.stringify(edited)) return;
    if (!current?.()) cancel();
    for (const [controller, ids] of jobs) {
      for (const id of ids) {
        const old = content.canvas.elements.find((e) => e.id === id);
        const next = slide.elements.find((e) => e.id === id);
        if (
          targets.has(id) ||
          !next ||
          next.type !== old?.type ||
          (next.type === 'text' &&
            (next.vertical || old.type !== 'text' || old.autoHeight !== next.autoHeight)) ||
          (next.type === 'shape' && !next.text?.content.trim())
        )
          ids.delete(id);
      }
      if (!ids.size) {
        controller.abort();
        jobs.delete(controller);
      }
    }
    // Keep the draft available to synchronous unload/undo even if fonts never settle.
    commitCourseEdit({ coalesceKey }, () => writeContent(sceneId, edited));
    const state = useStageStore.getState();
    const stageId = state.stage?.id;
    if (
      (!targets.size && !jobs.size) ||
      !stageId ||
      state.currentSceneId !== sceneId ||
      typeof document === 'undefined' ||
      !document.fonts
    )
      return;
    follow(stageId, sceneId, edited);
    if (!targets.size) return;
    const entry = useCourseTimeline.getState().lines[stageId]?.past.at(-1);
    if (!entry || entry.origin !== 'user' || entry.scenes[sceneId]?.after?.content !== edited)
      return;
    const controller = new AbortController();
    const active = new Set(targets);
    jobs.set(controller, active);
    const environment = () =>
      [
        'classroom-0.2.9',
        document.documentElement.lang,
        navigator.userAgent,
        navigator.language,
        window.devicePixelRatio,
      ].join('|');
    const version = environment();
    // Run outside the editor's React effects. Only the originating step may absorb the result.
    const work = Promise.resolve()
      .then(() => resolveLayout(slide, targets, controller.signal, version))
      .then((canvas) => {
        if (!canvas || controller.signal.aborted || !current?.() || version !== environment())
          return;
        const timeline = useCourseTimeline.getState();
        const past = timeline.lines[stageId]?.past;
        const start = past?.findIndex((item) => item.id === entry.id) ?? -1;
        if (!past || start < 0) return;
        const merge = (value: SlideContent) => mergeMeasurement(value, canvas, active);
        const content = canonicalContent(sceneId)!;
        const measured = merge(content);
        timeline.updateLine(stageId, (line) => ({
          ...line,
          past: amendHistory(past, start, sceneId, merge),
        }));
        useStageStore.getState().updateSceneMeasurement(sceneId, measured);
        follow(stageId, sceneId, measured);
      })
      .catch(() => {
        /* Unknown geometry leaves the edited draft and its legal frame intact. */
      })
      .finally(() => {
        jobs.delete(controller);
      });
    trackPendingLayout(work);
  }

  const apply = (sceneId: string, transaction: EditorTransaction) => {
    const content = canonicalContent(sceneId);
    if (!content || transaction.history === 'neutral') return;
    const next = applyEditorTransaction(content, transaction);
    // A numeric no-op may still be an explicit height fix.
    commit(
      sceneId,
      content,
      next,
      transaction.operations,
      transactionTextBurst(sceneId, transaction),
    );
  };

  return {
    sceneId: null,

    seed: (sceneId) => {
      cancel();
      set({ sceneId });
    },

    applyOp: (op) => {
      const { sceneId } = get();
      const content = sceneId ? canonicalContent(sceneId) : null;
      if (!sceneId || !content) return;
      // Legacy toolbar actions may arrive after their selected element was
      // deleted. Keep that one-operation UI path a silent no-op as before;
      // explicit transactions remain strict so callers cannot hide invalid
      // batch operations behind this compatibility behavior.
      if (
        'elementId' in op &&
        !content.canvas.elements.some((element) => element.id === op.elementId)
      ) {
        return;
      }
      apply(sceneId, { origin: 'toolbar', history: 'record', operations: [op] });
    },

    applyTransaction: (transaction) => {
      const { sceneId } = get();
      if (sceneId) apply(sceneId, transaction);
    },

    applyTransactionForScene: (sceneId, transaction) => {
      if (get().sceneId === sceneId) apply(sceneId, transaction);
    },

    commitContent: (sceneId, next) => {
      const content = canonicalContent(sceneId);
      if (!content) return;
      // A SceneProvider consumer's `updateSceneData` writes a complete
      // snapshot; the package editor sends transactions instead.
      const committed = commitSlideEdit({ past: [], present: content, future: [] }, next);
      if (committed.present === content) return;
      commit(sceneId, content, committed.present, [], textBurstOf(sceneId, content, next));
    },

    end: () => {
      cancel();
      set({ sceneId: null });
    },
  };
});

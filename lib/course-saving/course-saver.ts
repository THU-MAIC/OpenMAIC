/**
 * Saves the changes of one opened course through the Runtime's edit.
 *
 * - A save sends what differs from the server's copy this tab knows
 *   (`course-edit-plan.ts`), and the server sets that on the course as it is
 *   stored then. When two places changed the same field of a page, the last
 *   save stands. Regular saves follow one another.
 * - A regular retry reuses the same sequence. Unload cannot wait, so it sends
 *   a higher sequence covering every outstanding change. The Runtime orders
 *   these writes even when the browser disappears before either answer.
 */
import { nanoid } from 'nanoid';

import { byteLength, isAnswerLost, requestDeadline } from '@/lib/utils/runtime-command';
import type { Scene } from '@/lib/types/stage';
import { createRuntimeClient } from '@/runtime/contract/generated/sdk';

import {
  copyOf,
  planCourseEdit,
  recordAppliedEdit,
  type CourseChanges,
  type CourseContent,
  type CourseCopy,
  type CourseEditPlan,
} from './course-edit-plan';

/**
 * How many bytes of request bodies may be on their way as keepalive requests,
 * which outlive the page. Browsers refuse more than 64 KiB in total; the rest
 * is left for other keepalive requests of the page.
 */
export const KEEPALIVE_BUDGET_BYTES = 48 * 1024;

let keepaliveBytes = 0;

/** A small save goes on when the page closes while it is on its way. */
export const savingFetch: typeof fetch = async (url, init) => {
  const bytes = typeof init?.body === 'string' ? byteLength(init.body) : Infinity;
  const keepalive = keepaliveBytes + bytes <= KEEPALIVE_BUDGET_BYTES;
  if (keepalive) keepaliveBytes += bytes;
  try {
    return await fetch(url, { ...init, credentials: 'include', keepalive });
  } finally {
    if (keepalive) keepaliveBytes -= bytes;
  }
};

/** No token: the web server resolves the owner from the page's own identity. */
const runtime = createRuntimeClient({ baseUrl: '/api', fetch: savingFetch });

export interface UnloadSave {
  /** Leaving now would lose a change. */
  readonly losesChanges: boolean;
  /** Whether what was sent was accepted; null when nothing was sent. */
  readonly settled: Promise<boolean> | null;
}

type OrderedPlan = CourseEditPlan & { sequence: number; restate?: boolean };

export class CourseSaver {
  private readonly writer = nanoid();
  private sequence = 0;
  private acknowledged = 0;
  private departure?: Promise<boolean>;
  /** What the course held when the user went on to another one. */
  left?: CourseContent;
  private readonly copy: CourseCopy;
  private queue: Promise<unknown> = Promise.resolve();
  /** Unconfirmed fields to retry or include in a newer edit. */
  private pending: OrderedPlan | null = null;
  /** The last request failed; the next one may well fail too. */
  private failing = false;

  /** `stored` is the course as the server holds it. */
  constructor(
    readonly stageId: string,
    stored: CourseContent,
  ) {
    this.copy = copyOf(stored);
  }

  /**
   * Bring the server to what `read` answers once it is this save's turn.
   * `isStale` says the course was deleted since: nothing more is written, and
   * the save answers false.
   */
  save(read: () => CourseContent, changes: CourseChanges, isStale: () => boolean) {
    const work = async (): Promise<boolean> => {
      // A cancelled departure may still be sending. Only unload can jump
      // the queue. A retry keeps the original sequence, even after a timeout.
      while (!isStale() && (this.departure || this.pending)) {
        if (this.departure) await this.departure;
        else if (this.pending?.restate) break;
        else if (this.pending) await this.send(this.pending);
      }
      if (isStale()) return false;
      const plan = planCourseEdit(this.copy, read(), changes, this.pending?.body);
      if (plan) await this.send(this.ordered(plan));
      return true;
    };
    const turn = this.queue.then(work, work);
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  /**
   * Send what is left while the page unloads: one request, started before this
   * returns. Nothing is sent when a page with a project was touched: the regular
   * save stores the learner's part of it first, which takes more than one request.
   */
  saveOnUnload(content: CourseContent, changes: CourseChanges): UnloadSave {
    const { pending } = this;
    const edit = planCourseEdit(this.copy, content, changes, pending?.body);
    // The learner's part of a project is no change of the course, so no plan names it.
    const studied = content.scenes.some(
      (scene) => scene.content.type === 'pbl' && changes.pages.has(scene.id),
    );
    if (studied || !edit) return { losesChanges: studied || !!pending, settled: null };
    const plan = this.ordered(edit);
    if (
      plan.written.some((scene) => scene.content.type === 'pbl') ||
      keepaliveBytes + byteLength(JSON.stringify(plan.body)) > KEEPALIVE_BUDGET_BYTES
    ) {
      return { losesChanges: true, settled: null };
    }
    // Keep the existing warning until the final request is acknowledged.
    const isOvertaking = !!pending && wireOf(pending) !== wireOf(plan);
    const losesChanges = this.failing || isOvertaking;
    const settled = this.send(plan).then(
      () => true,
      () => false,
    );
    this.departure = settled;
    void settled.then(() => {
      if (this.departure === settled) this.departure = undefined;
    });
    return { losesChanges, settled };
  }

  /** What the server holds, as another read of this tab saw it. */
  recordServerPage(scene: Scene): void {
    this.copy.pages.set(scene.id, scene);
  }

  /** The place the server gives a page whose content was not read. */
  recordServerOrder(sceneId: string, order: number): void {
    const known = this.copy.pages.get(sceneId);
    if (known) this.copy.pages.set(sceneId, { ...known, order });
  }

  recordServerRemoval(sceneId: string): void {
    this.copy.pages.delete(sceneId);
  }

  /** Fields of the course the server holds, taken into the store by the sync. */
  recordServerStage(fields: Partial<CourseCopy['stage']>): void {
    this.copy.stage = { ...this.copy.stage, ...fields };
  }

  private ordered(plan: CourseEditPlan): OrderedPlan {
    const sequence = ++this.sequence;
    return {
      ...plan,
      sequence,
      body: {
        ...plan.body,
        saveOrder: { writer: this.writer, sequence },
      },
    };
  }

  private async send(plan: OrderedPlan): Promise<void> {
    const previous = this.pending;
    this.pending = plan;
    try {
      const signal = requestDeadline(plan.body);
      await runtime.editCourse({ id: this.stageId, body: plan.body }, { signal });
    } catch (error) {
      if (this.pending === plan) {
        this.failing = true;
        if (!isAnswerLost(error)) {
          // A refused retry says nothing about whether the original committed.
          // Send current values next time, even if they match our local copy.
          if (previous === plan) plan.restate = true;
          else this.pending = previous && previous.sequence > this.acknowledged ? previous : null;
        }
      }
      throw error;
    }
    if (this.pending === plan) {
      this.pending = null;
      this.failing = false;
    }
    // A late response must not roll back the baseline of the next diff.
    if (plan.sequence <= this.acknowledged) return;
    this.acknowledged = plan.sequence;
    recordAppliedEdit(this.copy, plan);
  }
}

/** What an edit says, without the times that differ between two sendings. */
function wireOf({ body }: CourseEditPlan): string {
  return JSON.stringify({
    ...body,
    saveOrder: undefined,
    scenes: body.scenes?.map((page) => ({
      ...page,
      content: { ...page.content, createdAt: 0, updatedAt: 0 },
    })),
  });
}

/**
 * Saves the changes of one opened course through the Runtime's edit.
 *
 * - A save sends what differs from the server's copy this tab knows
 *   (`course-edit-plan.ts`), and the server sets that on the course as it is
 *   stored then. When two places changed the same field of a page, the last
 *   save stands. Saves of a course follow one another.
 * - When an answer is lost, the same edit goes out again before anything newer:
 *   it may have been applied, and what it says may be undone here since.
 */
import { isAnswerLost } from '@/lib/utils/runtime-command';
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

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

/** As `HttpDocumentStore` bounds its requests: 30 seconds, and more for a large body on a slow link. */
const deadlineMs = (bytes: number) =>
  Math.min(30_000 + (bytes / (100 * 1024)) * 1_000, 10 * 60_000);

/** No token: the web server resolves the owner from the page's own identity. */
const runtime = createRuntimeClient({
  baseUrl: '/api',
  fetch: async (url, init) => {
    // A small save goes on when the page closes while it is on its way.
    const bytes = typeof init?.body === 'string' ? byteLength(init.body) : Infinity;
    const keepalive = keepaliveBytes + bytes <= KEEPALIVE_BUDGET_BYTES;
    if (keepalive) keepaliveBytes += bytes;
    try {
      return await fetch(url, { ...init, credentials: 'include', keepalive });
    } finally {
      if (keepalive) keepaliveBytes -= bytes;
    }
  },
});

export interface UnloadSave {
  /** Leaving now would lose a change. */
  readonly losesChanges: boolean;
  /** Whether what was sent was accepted; null when nothing was sent. */
  readonly settled: Promise<boolean> | null;
}

export class CourseSaver {
  /** What the course held when the user went on to another one. */
  left?: CourseContent;
  private readonly copy: CourseCopy;
  private queue: Promise<unknown> = Promise.resolve();
  /** On its way, or its answer was lost and it goes out again. */
  private pending: CourseEditPlan | null = null;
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
      if (this.pending && !isStale()) await this.send(this.pending);
      if (isStale()) return false;
      const plan = planCourseEdit(this.copy, read(), changes);
      if (plan) await this.send(plan);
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
    const plan = planCourseEdit(this.copy, content, changes);
    // The learner's part of a project is no change of the course, so no plan names it.
    const studied = content.scenes.some(
      (scene) => scene.content.type === 'pbl' && changes.pages.has(scene.id),
    );
    // What is on its way may still land: with nothing else to say, it was undone here.
    if (studied || !plan) return { losesChanges: studied || !!pending, settled: null };
    if (
      plan.written.some((scene) => scene.content.type === 'pbl') ||
      keepaliveBytes + byteLength(JSON.stringify(plan.body)) > KEEPALIVE_BUDGET_BYTES
    ) {
      return { losesChanges: true, settled: null };
    }
    // Two different edits on their way may arrive in either order.
    const isOvertaking = !!pending && wireOf(pending) !== wireOf(plan);
    const losesChanges = this.failing || isOvertaking;
    const settled = this.request(plan).then(
      () => true,
      () => false,
    );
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

  private async send(plan: CourseEditPlan): Promise<void> {
    this.pending = plan;
    try {
      await this.request(plan);
    } catch (error) {
      if (!isAnswerLost(error)) this.pending = null;
      throw error;
    }
    this.pending = null;
  }

  private async request(plan: CourseEditPlan): Promise<void> {
    // Until the answer is read: a request that never ends would hold up every later save.
    const deadline = new AbortController();
    const bytes = byteLength(JSON.stringify(plan.body));
    const timer = setTimeout(() => deadline.abort(), deadlineMs(bytes));
    try {
      const { signal } = deadline;
      await runtime.editCourse({ id: this.stageId, body: plan.body }, { signal });
    } catch (error) {
      this.failing = true;
      throw error;
    } finally {
      clearTimeout(timer);
    }
    this.failing = false;
    recordAppliedEdit(this.copy, plan);
  }
}

/** What an edit says, without the times that differ between two sendings. */
function wireOf({ body }: CourseEditPlan): string {
  return JSON.stringify({
    ...body,
    scenes: body.scenes?.map((page) => ({
      ...page,
      content: { ...page.content, createdAt: 0, updatedAt: 0 },
    })),
  });
}

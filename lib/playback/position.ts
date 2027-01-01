/**
 * Where the learner is in a course, across devices.
 *
 * The Runtime holds it (`GET` and `PUT /v1/courses/{id}/progress`). This
 * browser keeps a position only until the Runtime has it: it is written to the
 * device first and dropped once saved. So a position left behind is one that
 * could not be sent -- the network was gone, the page was closed, or an earlier
 * version saved it -- and the next visit goes on from it, unless the learner has
 * moved on elsewhere since.
 */
import { clearCurrentScene, loadCurrentScene } from '@/lib/document-store/current-scene';
import { createLogger } from '@/lib/logger';
import { clearCursor, loadCursor, saveCursor, type PlaybackCursor } from '@/lib/playback/cursor';
import { PENDING_SCENE_ID } from '@/lib/playback/pending-scene';
import { getLearnerKey, isLearnersOwn, learnerTurn } from '@/lib/runtime/learner-key';
import { createRuntimeClient, RuntimeApiError } from '@/runtime/contract/generated/sdk';

const log = createLogger('LearningPosition');

export interface LearningPosition {
  readonly sceneId: string;
  readonly actionIndex: number;
}

/** While a lecture plays on, its position is sent at most this often. */
export const PLAYING_SAVE_MS = 10_000;
/** Opening a course waits no longer than this for the position. */
export const LOAD_TIMEOUT_MS = 5_000;

const runtime = createRuntimeClient({
  baseUrl: '/api',
  fetch: (url, init) => fetch(url, { ...init, credentials: 'include', cache: 'no-store' }),
});

interface Course {
  position: LearningPosition | null;
  /** The position the Runtime has, as far as this page knows. */
  saved: LearningPosition | null;
  timer: ReturnType<typeof setTimeout> | null;
  sending: Promise<void> | null;
  queued: Promise<void> | null;
}

/** Whose positions this page keeps, once the server has said. */
let learner: string | undefined;

/** Ask who the learner is. An answer that comes after another account took over is not kept. */
async function askLearner(): Promise<void> {
  const turn = learnerTurn();
  try {
    const key = await getLearnerKey();
    if (turn === learnerTurn()) learner = key;
  } catch {
    // Not known: nothing is kept on the device until it is.
  }
}

const courses = new Map<string, Course>();

function courseOf(courseId: string): Course {
  let course = courses.get(courseId);
  if (!course) {
    course = { position: null, saved: null, timer: null, sending: null, queued: null };
    courses.set(courseId, course);
  }
  return course;
}

const same = (a: LearningPosition | null, b: LearningPosition | null) =>
  a?.sceneId === b?.sceneId && a?.actionIndex === b?.actionIndex;

/** The position left on this device. Earlier versions kept the page and the step apart. */
async function unsentPosition(courseId: string): Promise<PlaybackCursor | null> {
  const [cursor, page] = await Promise.all([loadCursor(courseId), loadCurrentScene(courseId)]);
  if (!page?.sceneId || page.sceneId === cursor?.sceneId) return cursor;
  if (cursor && Date.parse(cursor.updatedAt) >= Date.parse(page.updatedAt)) return cursor;
  return { sceneId: page.sceneId, actionIndex: 0, updatedAt: page.updatedAt };
}

async function savedPosition(courseId: string) {
  try {
    const { position } = await runtime.getCourseProgress(
      { id: courseId },
      { signal: AbortSignal.timeout(LOAD_TIMEOUT_MS) },
    );
    return position;
  } catch (error) {
    log.warn(`The position in course ${courseId} could not be read:`, error);
    return undefined;
  }
}

/** Where to open the course: read from the Runtime every time it is loaded. */
export async function loadPosition(courseId: string): Promise<LearningPosition | null> {
  const course = courseOf(courseId);
  const before = course.position;
  const turn = learnerTurn();
  const [left, saved] = await Promise.all([
    unsentPosition(courseId).catch(() => null),
    savedPosition(courseId),
    askLearner(),
  ]);
  // Read for the last account: the course is opened again for the one now.
  if (turn !== learnerTurn()) return null;
  const unsent = left && isLearnersOwn(left.learnerKey, learner) ? left : null;
  if (saved !== undefined) course.saved = saved;
  // The learner has moved while it was read.
  if (course.position !== before) return course.position;
  const newer = unsent && !(saved && saved.updatedAt >= Date.parse(unsent.updatedAt));
  if (newer && !same(unsent, saved ?? null)) {
    course.position = { sceneId: unsent.sceneId, actionIndex: unsent.actionIndex };
    if (saved !== undefined) void send(courseId);
  } else {
    course.position = saved ?? null;
    if (unsent) void forgetUnsent(courseId, unsent);
  }
  return course.position;
}

/** The last known position in the course, without asking the Runtime. */
export function currentPosition(courseId: string): LearningPosition | null {
  return courses.get(courseId)?.position ?? null;
}

/** The learner went to a page: saved at once. */
export function moveToPage(courseId: string, sceneId: string | null): Promise<void> {
  // A page still being made has no id to come back to.
  if (!sceneId || sceneId === PENDING_SCENE_ID) return Promise.resolve();
  const course = courseOf(courseId);
  if (course.position?.sceneId !== sceneId)
    return note(courseId, { sceneId, actionIndex: 0 }, true);
  return Promise.resolve();
}

/** The lecture reached a step: saved soon, or with {@link flushPositions}; at once on another page. */
export function moveToStep(courseId: string, position: LearningPosition): void {
  void note(courseId, position, courseOf(courseId).position?.sceneId !== position.sceneId);
}

async function note(courseId: string, position: LearningPosition, now: boolean): Promise<void> {
  const course = courseOf(courseId);
  if (same(course.position, position)) return;
  course.position = position;
  // On the device only when it is known whose it is: anybody would take it over.
  if (learner) {
    const unsent = { ...position, updatedAt: new Date().toISOString(), learnerKey: learner };
    await saveCursor(courseId, unsent).catch((error) =>
      log.warn(`The position in course ${courseId} could not be kept:`, error),
    );
  }
  if (now) void send(courseId);
  else course.timer ??= setTimeout(() => void send(courseId), PLAYING_SAVE_MS);
}

/** One request per course at a time, so an older position cannot arrive last. */
function send(courseId: string): Promise<void> {
  const course = courseOf(courseId);
  if (course.timer) clearTimeout(course.timer);
  course.timer = null;
  if (course.sending) {
    return (course.queued ??= course.sending.then(() => {
      course.queued = null;
      return send(courseId);
    }));
  }
  const position = course.position;
  if (!position || same(position, course.saved)) return Promise.resolve();
  course.sending = put(courseId, course, position).finally(() => {
    course.sending = null;
  });
  return course.sending;
}

async function put(courseId: string, course: Course, position: LearningPosition): Promise<void> {
  const { sceneId, actionIndex } = position;
  try {
    // Outlives the page: the last move before it is closed counts too.
    await runtime.putCourseProgress(
      { id: courseId, body: { sceneId, actionIndex } },
      { keepalive: true },
    );
  } catch (error) {
    // It stays on this device; the next move, or the next visit, sends it.
    if (!(error instanceof RuntimeApiError && error.status === 404)) {
      log.warn(`The position in course ${courseId} could not be saved:`, error);
    }
    return;
  }
  course.saved = position;
  await forgetUnsent(courseId, position);
}

/** Drop what is left on the device, unless it has moved on since. */
async function forgetUnsent(courseId: string, position: LearningPosition): Promise<void> {
  try {
    if (same(await unsentPosition(courseId), position)) await clearDevice(courseId);
  } catch (error) {
    log.warn(`The position in course ${courseId} could not be cleared:`, error);
  }
}

/** The course is deleted: nothing more is kept or sent. */
export async function forgetPosition(courseId: string): Promise<void> {
  const timer = courses.get(courseId)?.timer;
  if (timer) clearTimeout(timer);
  courses.delete(courseId);
  await clearDevice(courseId);
}

async function clearDevice(courseId: string): Promise<void> {
  await Promise.all([clearCursor(courseId), clearCurrentScene(courseId)]);
}

/** Send what is waiting: the lecture paused, or the page is about to go. */
export function flushPositions(): void {
  for (const [courseId, course] of courses) {
    if (!same(course.position, course.saved)) void send(courseId);
  }
}

/** Another account from here on: what this page knows is the last one's. */
function forgetLearner(): void {
  for (const { timer } of courses.values()) if (timer) clearTimeout(timer);
  courses.clear();
  learner = undefined;
  void askLearner();
}

if (typeof window !== 'undefined') {
  window.addEventListener('auth-change', forgetLearner);
  window.addEventListener('pagehide', flushPositions);
  window.addEventListener('online', flushPositions);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPositions();
  });
}

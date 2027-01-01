/**
 * A learner's attempts at the quizzes of a course: one `quizAttempt` session of
 * the runtime store per attempt, holding its present state in one record. The
 * browser wrote these itself before; what it left is read as it is.
 *
 * An attempt goes from draft to submitted to reviewed. What is handed in is
 * marked against the questions the course has at that moment, which are kept
 * with it: an edit of the course afterwards changes neither the result nor what
 * the learner sees of it.
 */
import type { QuizQuestion, RuntimeRecord } from '@openmaic/dsl';
import type { Queryable } from '@openmaic/storage/document/pg';

import { fenceOwnerWrite } from '@/lib/persistence/owner-merges';
import { runTransaction, type TransactionSource } from '@/lib/persistence/owner-transaction';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { gradeChoiceQuestions, isShortAnswer } from '@/lib/quiz/grading';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import { lockLearnerState, putLearnerRecord } from '@/lib/server/courses/learner-record';
import { readCourseScenes } from '@/lib/server/courses/read';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

const KIND = 'quizAttempt';
/** The id of a new attempt. Sessions of other kinds have ids of their own form, which a client may not take. */
const NEW_ATTEMPT = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** How long the model may take, and when a grading nobody finished counts as ended. */
export const GRADING_MS = 90_000;
const ABANDONED_MS = GRADING_MS + 10_000;

export type QuizAnswers = Record<string, string | string[]>;

/** As stored, and as earlier versions stored it; those had no `ungraded`. */
export interface StoredResult {
  questionId: string;
  correct: boolean | null;
  status: 'correct' | 'incorrect' | 'ungraded';
  earned: number;
  aiComment?: string;
  errorCode?: string;
}

interface StoredAttempt {
  payloadVersion: 1;
  phase: 'draft' | 'submitted' | 'reviewed';
  answers: QuizAnswers;
  /** What there is of the results; complete once reviewed. */
  results?: StoredResult[];
  /** Absent on an attempt an earlier version stored. */
  questions?: QuizQuestion[];
  language?: string;
  /** Names one grading: only the one begun last may finish the attempt. */
  gradingStartedAt?: number;
}

export interface QuizAttemptView {
  sceneId: string;
  attemptId: string;
  phase: 'answering' | 'grading' | 'graded';
  answers: QuizAnswers;
  questions?: QuizQuestion[];
  results?: { questionId: string; status: StoredResult['status']; earned: number }[];
  updatedAt: number;
}

/** What the model still has to do for an attempt, once the transaction is committed. */
export interface GradingWork {
  attemptId: string;
  startedAt: number;
  questions: QuizQuestion[];
  answers: QuizAnswers;
  language?: string;
}

/** The caller does not know the latest attempt: another tab or device went on. */
export class QuizAttemptMovedError extends Error {}
/** The answers are to other questions than the course has now. */
export class QuizChangedError extends Error {}
export class QuizAnswerMissingError extends Error {}

interface Attempt {
  id: string;
  sceneId: string;
  seq: number;
  createdAt: string;
  updatedAt: string;
  stored: StoredAttempt;
}

interface AttemptRow extends Record<string, unknown> {
  id: string;
  scene_id: string;
  seq: string;
  created_at: string;
  updated_at: string;
  data: RuntimeRecord;
}

function toAttempt(row: AttemptRow): Attempt {
  return {
    id: row.id,
    sceneId: row.scene_id,
    seq: Number(row.seq),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    stored: row.data.payload as StoredAttempt,
  };
}

/** The attempt begun last at each quiz, or at the one asked for. */
async function latestAttempts(
  db: Queryable,
  ownerId: string,
  courseId: string,
  sceneId: string | null,
): Promise<Attempt[]> {
  const { rows } = await db.query<AttemptRow>(
    `SELECT DISTINCT ON (latest.scene_id)
            sessions.id, latest.scene_id, latest.seq::text, sessions.created_at,
            latest.created_at AS updated_at, latest.data
       FROM runtime_sessions AS sessions
       JOIN LATERAL (SELECT scene_id, seq, created_at, data FROM runtime_records
                      WHERE session_id = sessions.id ORDER BY seq DESC LIMIT 1) AS latest ON TRUE
      WHERE sessions.stage_id = $1 AND sessions.learner_key = $2 AND sessions.kind = $3
        AND latest.scene_id IS NOT NULL AND ($4::text IS NULL OR latest.scene_id = $4)
      ORDER BY latest.scene_id, sessions.created_at COLLATE "C" DESC, sessions.id DESC`,
    [courseId, ownerId, KIND, sceneId],
  );
  return rows.map(toAttempt);
}

/** The questions of quizzes as the course has them now, by page. */
async function currentQuestions(
  db: Queryable,
  principal: OwnerPrincipal,
  courseId: string,
  sceneIds: string[],
  options?: { inTransaction: boolean },
): Promise<Map<string, QuizQuestion[]>> {
  const questions = new Map<string, QuizQuestion[]>();
  for (let left = sceneIds; left.length > 0; ) {
    const { scenes, remaining } = await readCourseScenes(db, principal, courseId, left, options);
    for (const { scene } of scenes) {
      if (scene.content.type === 'quiz') questions.set(scene.id, scene.content.questions);
    }
    left = [...remaining];
  }
  return questions;
}

/** The questions of one quiz, read in the transaction of a write to an attempt. */
async function questionsNow(
  db: Queryable,
  principal: OwnerPrincipal,
  courseId: string,
  sceneId: string,
): Promise<QuizQuestion[] | undefined> {
  const options = { inTransaction: true };
  return (await currentQuestions(db, principal, courseId, [sceneId], options)).get(sceneId);
}

const isAbandoned = ({ phase, gradingStartedAt }: StoredAttempt, now: number) =>
  phase === 'submitted' && now - (gradingStartedAt ?? 0) > ABANDONED_MS;

const ungraded = (questionId: string): StoredResult => ({
  questionId,
  correct: null,
  status: 'ungraded',
  earned: 0,
});

/** A result for every question, in their order: what is missing was not graded. */
function complete(questions: QuizQuestion[], results: StoredResult[] = []): StoredResult[] {
  const known = new Map(results.map((result) => [result.questionId, result]));
  return questions.map(({ id }) => known.get(id) ?? ungraded(id));
}

/**
 * An attempt that was handed in, as it stands now. One stored by an earlier
 * version has no questions with it, and one whose grading was cut off there has
 * no results either: those of the course are taken.
 */
function handedIn({ stored }: Attempt, current: QuizQuestion[] | undefined) {
  const questions = stored.questions ?? current ?? [];
  const known: StoredResult[] = stored.results ?? gradeChoiceQuestions(questions, stored.answers);
  // The course may have lost questions that were graded: their results stand.
  const results = questions.length > 0 ? complete(questions, known) : known;
  return { questions, results };
}

function view(attempt: Attempt, current: QuizQuestion[] | undefined, now: number): QuizAttemptView {
  const { stored, sceneId, id } = attempt;
  const base = {
    sceneId,
    attemptId: id,
    answers: stored.answers,
    updatedAt: Date.parse(attempt.updatedAt),
  };
  if (stored.phase === 'draft') return { ...base, phase: 'answering' };
  if (stored.phase === 'submitted' && !isAbandoned(stored, now)) {
    return { ...base, phase: 'grading' };
  }
  const { questions, results } = handedIn(attempt, current);
  return {
    ...base,
    phase: 'graded',
    questions,
    results: results.map(({ questionId, status, earned, aiComment, errorCode }) => ({
      questionId,
      status,
      earned,
      ...(aiComment ? { comment: aiComment } : {}),
      ...(errorCode ? { errorCode } : {}),
    })),
  };
}

const needsCourse = ({ stored }: Attempt) => stored.phase !== 'draft' && !stored.questions;

export async function readQuizAttempts(
  db: Queryable,
  principal: OwnerPrincipal,
  courseId: string,
  options?: { inTransaction: boolean },
): Promise<QuizAttemptView[]> {
  await authorizeCourseRead(db, principal, courseId);
  const attempts = await latestAttempts(db, principal.ownerId, courseId, null);
  const old = attempts.filter(needsCourse).map(({ sceneId }) => sceneId);
  const current = await currentQuestions(db, principal, courseId, old, options);
  const now = Date.now();
  return attempts.map((attempt) => view(attempt, current.get(attempt.sceneId), now));
}

export interface AttemptWrite {
  attemptId: string;
  previous: string | null;
  answers: QuizAnswers;
}

/** The caller's latest attempt at one quiz, held until the transaction ends. */
async function withLatest<T>(
  principal: OwnerPrincipal,
  courseId: string,
  sceneId: string,
  body: (db: Queryable, latest: Attempt | undefined) => Promise<T>,
): Promise<T> {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  return runTransaction(pool as unknown as TransactionSource, async (db) => {
    await fenceOwnerWrite(db, principal.ownerId, courseId);
    await authorizeCourseRead(db, principal, courseId);
    await lockLearnerState(db, KIND, principal.ownerId, courseId, sceneId);
    const [found] = await latestAttempts(db, principal.ownerId, courseId, sceneId);
    if (!found) return body(db, undefined);
    // A grading that ends holds the session, not the lock above.
    await db.query('SELECT id FROM runtime_sessions WHERE id = $1 FOR UPDATE', [found.id]);
    const [latest] = await latestAttempts(db, principal.ownerId, courseId, sceneId);
    return body(db, latest);
  });
}

/** Where a write goes: the draft it continues, or a new attempt after a finished one. */
async function targetOf(db: Queryable, latest: Attempt | undefined, write: AttemptWrite) {
  if (latest?.id === write.attemptId) {
    if (latest.stored.phase === 'draft') return { replaces: latest.seq, at: new Date() };
    throw new QuizAttemptMovedError('The attempt was already handed in');
  }
  const follows = (latest?.id ?? null) === write.previous && latest?.stored.phase !== 'draft';
  if (!follows || !NEW_ATTEMPT.test(write.attemptId)) {
    throw new QuizAttemptMovedError('There is a later attempt than the one named');
  }
  const { rows } = await db.query('SELECT 1 FROM runtime_sessions WHERE id = $1', [
    write.attemptId,
  ]);
  if (rows.length > 0) throw new QuizAttemptMovedError('The id belongs to another attempt');
  // Attempts are told apart by when they began, which a browser's clock wrote before.
  const after = latest ? Date.parse(latest.createdAt) + 1 : 0;
  return { replaces: null, at: new Date(Math.max(Date.now(), after)) };
}

interface Put {
  ownerId: string;
  courseId: string;
  sceneId: string;
  attemptId: string;
  replaces: number | null;
  at: Date;
}

async function put(db: Queryable, where: Put, stored: StoredAttempt): Promise<Attempt> {
  const at = where.at.toISOString();
  await putLearnerRecord(db, {
    ...where,
    sessionId: where.attemptId,
    kind: KIND,
    payload: stored,
    status: stored.phase === 'reviewed' ? 'completed' : 'active',
    at,
  });
  const seq = (where.replaces ?? -1) + 1;
  return {
    id: where.attemptId,
    sceneId: where.sceneId,
    seq,
    createdAt: at,
    updatedAt: at,
    stored,
  };
}

export function saveQuizDraft(
  principal: OwnerPrincipal,
  courseId: string,
  sceneId: string,
  write: AttemptWrite,
): Promise<QuizAttemptView> {
  const { ownerId } = principal;
  return withLatest(principal, courseId, sceneId, async (db, latest) => {
    const target = await targetOf(db, latest, write);
    const saved = await put(
      db,
      { ownerId, courseId, sceneId, attemptId: write.attemptId, ...target },
      { payloadVersion: 1, phase: 'draft', answers: write.answers },
    );
    return view(saved, undefined, Date.now());
  });
}

/** Every question has an answer that can be chosen, and there is none to another question. */
function checkAnswers(questions: QuizQuestion[], answers: QuizAnswers): void {
  const known = new Map(questions.map((question) => [question.id, question]));
  const changed = new QuizChangedError('The answers are to other questions than the quiz has');
  for (const id of Object.keys(answers)) if (!known.has(id)) throw changed;
  for (const question of known.values()) {
    const answer = answers[question.id];
    if (answer === undefined) throw changed;
    const given = [answer].flat();
    if (!given.some((text) => text.trim().length > 0)) {
      throw new QuizAnswerMissingError(`Question ${JSON.stringify(question.id)} has no answer`);
    }
    if (isShortAnswer(question)) {
      // One text: a list of them would be longer than an answer may be.
      if (typeof answer !== 'string') throw changed;
      continue;
    }
    const values = new Set(question.options?.map(({ value }) => value));
    if (!given.every((value) => values.has(value))) throw changed;
  }
}

export interface Handled {
  attempt: QuizAttemptView;
  /** Set when the caller has to have the rest graded. */
  work?: GradingWork;
}

/** The attempt with its results, or on its way to them when `open` questions are left. */
async function settle(db: Queryable, where: Put, attempt: StoredAttempt): Promise<Handled> {
  const results = attempt.results ?? [];
  const done = new Set(results.map(({ questionId }) => questionId));
  const open = attempt.questions!.filter(({ id }) => !done.has(id));
  if (open.length === 0) {
    const reviewed = complete(attempt.questions!, results);
    const saved = await put(db, where, { ...attempt, phase: 'reviewed', results: reviewed });
    return { attempt: view(saved, undefined, Date.now()) };
  }
  const startedAt = Date.now();
  const saved = await put(db, where, {
    ...attempt,
    phase: 'submitted',
    gradingStartedAt: startedAt,
  });
  const { answers, language } = attempt;
  return {
    attempt: view(saved, undefined, startedAt),
    work: { attemptId: where.attemptId, startedAt, questions: open, answers, language },
  };
}

/** Hand the answers in. Handing in the same attempt again answers how it stands. */
export function submitQuiz(
  principal: OwnerPrincipal,
  courseId: string,
  sceneId: string,
  write: AttemptWrite & { language?: string },
): Promise<Handled> {
  const { ownerId } = principal;
  return withLatest(principal, courseId, sceneId, async (db, latest) => {
    const questions = await questionsNow(db, principal, courseId, sceneId);
    if (latest?.id === write.attemptId && latest.stored.phase !== 'draft') {
      return { attempt: view(latest, questions, Date.now()) };
    }
    const target = await targetOf(db, latest, write);
    if (!questions) throw new QuizChangedError('The course no longer has this quiz');
    checkAnswers(questions, write.answers);
    return settle(
      db,
      { ownerId, courseId, sceneId, attemptId: write.attemptId, ...target },
      {
        payloadVersion: 1,
        phase: 'submitted',
        answers: write.answers,
        questions,
        results: gradeChoiceQuestions(questions, write.answers),
        ...(write.language ? { language: write.language } : {}),
      },
    );
  });
}

/** Grade what is still ungraded. While a grading runs, or with nothing left, nothing begins. */
export function regradeQuiz(
  principal: OwnerPrincipal,
  courseId: string,
  sceneId: string,
  attemptId: string,
): Promise<Handled> {
  const { ownerId } = principal;
  return withLatest(principal, courseId, sceneId, async (db, latest) => {
    if (latest?.id !== attemptId || latest.stored.phase === 'draft') {
      throw new QuizAttemptMovedError('There is a later attempt than the one named');
    }
    const now = Date.now();
    const current = needsCourse(latest)
      ? await questionsNow(db, principal, courseId, sceneId)
      : undefined;
    const shown = view(latest, current, now);
    if (!shown.results?.some(({ status }) => status === 'ungraded')) return { attempt: shown };
    const { questions, results } = handedIn(latest, current);
    return settle(
      db,
      { ownerId, courseId, sceneId, attemptId, replaces: latest.seq, at: new Date(now) },
      {
        ...latest.stored,
        questions,
        results: results.filter(({ status }) => status !== 'ungraded'),
      },
    );
  });
}

/** Keep what the model answered, unless the attempt has been graded anew or is gone. */
export async function finishGrading(work: GradingWork, graded: StoredResult[]): Promise<void> {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  await runTransaction(pool as unknown as TransactionSource, async (db) => {
    const { rows: sessions } = await db.query<{ stage_id: string; learner_key: string }>(
      'SELECT stage_id, learner_key FROM runtime_sessions WHERE id = $1 FOR UPDATE',
      [work.attemptId],
    );
    const session = sessions[0];
    if (!session) return;
    const { rows } = await db.query<AttemptRow>(
      `SELECT session_id AS id, scene_id, seq::text, created_at, created_at AS updated_at, data
         FROM runtime_records WHERE session_id = $1 ORDER BY seq DESC LIMIT 1`,
      [work.attemptId],
    );
    if (!rows[0]) return;
    const { stored, seq, sceneId } = toAttempt(rows[0]);
    if (stored.phase !== 'submitted' || stored.gradingStartedAt !== work.startedAt) return;
    await put(
      db,
      {
        // Whoever it belongs to now: a visitor may have signed in meanwhile.
        ownerId: session.learner_key,
        courseId: session.stage_id,
        sceneId,
        attemptId: work.attemptId,
        replaces: seq,
        at: new Date(),
      },
      {
        ...stored,
        phase: 'reviewed',
        results: complete(stored.questions!, [...(stored.results ?? []), ...graded]),
      },
    );
  });
}

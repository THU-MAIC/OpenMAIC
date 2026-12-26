import type { QuestionResult } from '@/lib/quiz/grading';

/**
 * What this browser keeps of quizzes: the answers the Runtime does not have yet
 * (the journal), and the reader of what earlier versions kept.
 *
 * Before the server held the attempts, up to four keys described one quiz:
 *
 *   quizDraft:<sceneId>
 *   quizAnswers:<sceneId>
 *   quizResults:<sceneId>
 *   quizAttemptId:<sceneId>
 *
 * The one-time import (`lib/legacy-browser-import/`) reads all four. The
 * version before this one used the first and the last as its journal, which
 * {@link readJournal} still takes over.
 */

export const DRAFT_KEY_PREFIX = 'quizDraft:';
export const ANSWERS_KEY_PREFIX = 'quizAnswers:';
export const RESULTS_KEY_PREFIX = 'quizResults:';
export const ATTEMPT_ID_KEY_PREFIX = 'quizAttemptId:';

export type QuizAnswers = Record<string, string | string[]>;

export type SubmittedState =
  | { kind: 'reviewing'; answers: QuizAnswers; results: QuestionResult[] }
  | { kind: 'answering'; answers: QuizAnswers }
  | null;

export interface LegacyQuizStateSnapshot {
  hasState: boolean;
  draft: QuizAnswers | null;
  submitted: SubmittedState;
  attemptId: string | null;
  rawDraft: string | null;
  rawAnswers: string | null;
  rawResults: string | null;
  rawAttemptId: string | null;
}

function isQuizAnswers(value: unknown): value is QuizAnswers {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (answer) =>
        typeof answer === 'string' ||
        (Array.isArray(answer) && answer.every((item) => typeof item === 'string')),
    )
  );
}

export function hasLegacyQuizState(sceneId: string): boolean {
  return [DRAFT_KEY_PREFIX, ANSWERS_KEY_PREFIX, RESULTS_KEY_PREFIX, ATTEMPT_ID_KEY_PREFIX].some(
    (prefix) => safeGet(prefix + sceneId) !== null,
  );
}

function safeGet(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(key, value);
  } catch {
    // Without storage, answers are lost only if they cannot be sent.
  }
}

function safeRemove(key: string): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

/** Parse legacy post-submit state: answers + optional graded results. */
export function readSubmittedState(sceneId: string): SubmittedState {
  const rawA = safeGet(ANSWERS_KEY_PREFIX + sceneId);
  const rawR = safeGet(RESULTS_KEY_PREFIX + sceneId);
  return parseSubmittedState(rawA, rawR);
}

function parseSubmittedState(rawA: string | null, rawR: string | null): SubmittedState {
  if (!rawA) return null;
  try {
    const answers = JSON.parse(rawA) as unknown;
    if (!isQuizAnswers(answers)) return null;
    if (rawR) {
      const results = JSON.parse(rawR) as QuestionResult[];
      if (Array.isArray(results)) {
        return { kind: 'reviewing', answers, results };
      }
    }
    return { kind: 'answering', answers };
  } catch {
    return null;
  }
}

export function readDraftState(sceneId: string): QuizAnswers | null {
  const raw = safeGet(DRAFT_KEY_PREFIX + sceneId);
  return parseDraftState(raw);
}

function parseDraftState(raw: string | null): QuizAnswers | null {
  if (!raw) return null;
  try {
    const answers = JSON.parse(raw) as unknown;
    return isQuizAnswers(answers) ? answers : null;
  } catch {
    return null;
  }
}

/** Read the legacy attempt pointer only to order one-time migration snapshots. */
export function readLegacyAttemptId(sceneId: string): string | null {
  const attemptId = safeGet(ATTEMPT_ID_KEY_PREFIX + sceneId);
  return attemptId && attemptId.trim().length > 0 ? attemptId : null;
}

/** Capture one coherent cleanup token for a one-time legacy migration. */
export function readLegacyQuizStateSnapshot(sceneId: string): LegacyQuizStateSnapshot {
  const rawDraft = safeGet(DRAFT_KEY_PREFIX + sceneId);
  const rawAnswers = safeGet(ANSWERS_KEY_PREFIX + sceneId);
  const rawResults = safeGet(RESULTS_KEY_PREFIX + sceneId);
  const rawAttemptId = safeGet(ATTEMPT_ID_KEY_PREFIX + sceneId);
  return {
    hasState: [rawDraft, rawAnswers, rawResults, rawAttemptId].some((value) => value !== null),
    draft: parseDraftState(rawDraft),
    submitted: parseSubmittedState(rawAnswers, rawResults),
    attemptId: rawAttemptId && rawAttemptId.trim().length > 0 ? rawAttemptId : null,
    rawDraft,
    rawAnswers,
    rawResults,
    rawAttemptId,
  };
}

/** Answers given on this device that the Runtime does not have yet. */
export interface QuizJournal {
  readonly attemptId: string;
  /** The attempt this one follows. */
  readonly previous: string | null;
  readonly answers: QuizAnswers;
  /** Whose they are, where it was known. */
  readonly learnerKey?: string;
}

const journalKey = (stageId: string, sceneId: string) => `quizJournal:${stageId}:${sceneId}`;

export function readJournal(stageId: string, sceneId: string): QuizJournal | null {
  try {
    const raw = safeGet(journalKey(stageId, sceneId));
    const journal = raw && (JSON.parse(raw) as QuizJournal);
    if (journal && typeof journal.attemptId === 'string' && isQuizAnswers(journal.answers)) {
      return journal;
    }
  } catch {
    // Not one of ours: as if there were none.
  }
  return journalOfPreviousVersion(stageId, sceneId);
}

/** Its keys name the page only; the attempt's id also names the course and the learner. */
function journalOfPreviousVersion(stageId: string, sceneId: string): QuizJournal | null {
  const answers = readDraftState(sceneId);
  const attemptId = readLegacyAttemptId(sceneId);
  const [kind, stage, scene, learner] = attemptId?.split(':') ?? [];
  if (!answers || !attemptId || kind !== 'quiz-attempt' || !learner) return null;
  if (stage !== encodeURIComponent(stageId) || scene !== encodeURIComponent(sceneId)) return null;
  return { attemptId, previous: null, answers, learnerKey: decodeURIComponent(learner) };
}

export function writeJournal(stageId: string, sceneId: string, journal: QuizJournal): void {
  safeSet(journalKey(stageId, sceneId), JSON.stringify(journal));
}

export function clearJournal(stageId: string, sceneId: string): void {
  if (journalOfPreviousVersion(stageId, sceneId)) {
    safeRemove(DRAFT_KEY_PREFIX + sceneId);
    safeRemove(ATTEMPT_ID_KEY_PREFIX + sceneId);
  }
  safeRemove(journalKey(stageId, sceneId));
}

/** Everything this browser keeps of the quiz on one page, when its course is deleted. */
export function clearAllForScene(stageId: string, sceneId: string): void {
  safeRemove(journalKey(stageId, sceneId));
  safeRemove(DRAFT_KEY_PREFIX + sceneId);
  safeRemove(ANSWERS_KEY_PREFIX + sceneId);
  safeRemove(RESULTS_KEY_PREFIX + sceneId);
  safeRemove(ATTEMPT_ID_KEY_PREFIX + sceneId);
}

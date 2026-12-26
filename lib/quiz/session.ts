/**
 * One quiz as it is taken on one page: what is on screen, what is sent to the
 * Runtime, and what stays on this device until it has arrived. Free of React,
 * so it can be tested.
 *
 * Answers are written to the device as they are given and sent shortly after.
 * Handing in sends them all, so nothing depends on a draft having arrived.
 * If another attempt got there first, keep the submission for another try.
 */
import isEqual from 'lodash/isEqual';

import { RuntimeApiError } from '@/runtime/contract/generated/sdk';
import { createLogger } from '@/lib/logger';
import { getLearnerKey, isLearnersOwn, learnerTurn } from '@/lib/runtime/learner-key';
import type { QuizQuestion } from '@/lib/types/stage';

import { loadQuizAttempts, quizRuntime, type QuizAttempt, type QuizResult } from './attempts';
import { isShortAnswer } from './grading';
import {
  clearJournal,
  readJournal,
  writeJournal,
  type QuizAnswers,
  type QuizJournal,
} from './persistence';

const log = createLogger('Quiz');

const DRAFT_DELAY_MS = 500;
const GRADING_POLL_MS = 2_000;
/** A quarter of the 64 KiB browsers allow, whatever the script the answers are in. */
const KEEPALIVE_CHARS = 16_000;

export type QuizPhase = 'not_started' | 'answering' | 'submitting' | 'grading' | 'reviewing';

export interface QuizState {
  readonly status: 'loading' | 'error' | 'ready';
  readonly phase: QuizPhase;
  readonly answers: QuizAnswers;
  /** Set while reviewing: the questions that were answered, and their marks. */
  readonly questions: readonly QuizQuestion[];
  readonly results: readonly QuizResult[];
  /** What handing in, or asking for another grading, failed with. `''` without a code. */
  readonly failure: string | null;
}

export interface QuizSessionOptions {
  readonly stageId: string;
  readonly sceneId: string;
  /** It was graded while the learner was here. */
  readonly onReviewed: () => void;
}

const INITIAL: QuizState = {
  status: 'loading',
  phase: 'not_started',
  answers: {},
  questions: [],
  results: [],
  failure: null,
};

const isEmpty = (answers: QuizAnswers) => Object.keys(answers).length === 0;

/** The answers that fit the questions on the page: an edit can take away a question or an option. */
export function answersFor(questions: readonly QuizQuestion[], answers: QuizAnswers): QuizAnswers {
  const kept: QuizAnswers = {};
  for (const question of questions) {
    const answer = answers[question.id];
    if (answer === undefined) continue;
    if (isShortAnswer(question)) {
      kept[question.id] = answer;
      continue;
    }
    const values = new Set(question.options?.map(({ value }) => value));
    if (Array.isArray(answer)) kept[question.id] = answer.filter((value) => values.has(value));
    else if (values.has(answer)) kept[question.id] = answer;
  }
  return kept;
}

/**
 * The last write to each quiz. One at a time, so an older one cannot arrive
 * last, also when the learner left the quiz and came back to a new session.
 */
const writing = new Map<string, Promise<void>>();

export class QuizSession {
  private state = INITIAL;
  private readonly listeners = new Set<() => void>();
  /** The attempt on screen, and the one it follows. */
  private attemptId = '';
  private previous: string | null = null;
  /** Answers given here that the Runtime does not have yet. */
  private unsent = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Raised by whatever makes a read that is under way out of date. */
  private turn = 0;
  private closed = false;
  private learner: string | undefined;
  /** Who was signed in when the quiz was read, as {@link learnerTurn} counts. */
  private readFor = learnerTurn();

  constructor(private readonly options: QuizSessionOptions) {}

  readonly getState = (): QuizState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<QuizState>): void {
    if (this.closed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** Read the quiz, also when another account takes over the page. */
  async load(): Promise<void> {
    this.closed = false;
    this.readFor = learnerTurn();
    // What is not sent yet stays on the device, for whoever gave it.
    this.stopTimer();
    this.unsent = false;
    const turn = ++this.turn;
    this.set({ ...INITIAL });
    // Read first: a page just left may be sending these now, and be done with
    // them before the Runtime's answer, which does not have them yet, arrives.
    const left = readJournal(this.options.stageId, this.options.sceneId);
    try {
      const [attempts, learner] = await Promise.all([
        loadQuizAttempts(this.options.stageId),
        // Without it, answers kept on the device could not be told from another account's.
        getLearnerKey(),
      ]);
      if (turn !== this.turn) return;
      this.learner = learner;
      this.show(attempts.get(this.options.sceneId), this.leftHere(left));
    } catch (error) {
      log.warn('The quiz could not be read:', error);
      if (turn === this.turn) this.set({ status: 'error' });
    }
  }

  /** What another tab or device did meanwhile, once this one is looked at again. */
  async refresh(): Promise<void> {
    const { status, phase } = this.state;
    if (status !== 'ready' || phase === 'submitting') return;
    if (this.unsent) return void this.sendDraft();
    const turn = this.turn;
    try {
      const attempts = await loadQuizAttempts(this.options.stageId);
      const latest = attempts.get(this.options.sceneId);
      // Begun again here, and not yet answered: the Runtime knows the one before.
      const known = !latest || latest.attemptId === this.previous;
      if (turn === this.turn && !this.unsent && !known) this.show(latest);
    } catch (error) {
      log.warn('The quiz could not be read again:', error);
    } finally {
      // The next look at a grading, whether or not this one succeeded.
      if (turn === this.turn && this.state.phase === 'grading') this.pollLater();
    }
  }

  /** `left` only while loading: later, what the device keeps may be another window's. */
  private show(attempt: QuizAttempt | undefined, left: QuizJournal | null = null): void {
    const { stageId, sceneId, onReviewed } = this.options;
    const wasGrading = this.state.phase === 'grading' || this.state.phase === 'submitting';
    const answering = !attempt || attempt.phase === 'answering';
    // Answers that could not be sent: to this attempt, or to one never begun there.
    const goesOn = left && (attempt ? left.attemptId === attempt.attemptId && answering : true);
    // To the one after this, or this result has other answers and got there first.
    const handedIn = left && attempt && !answering && left.attemptId === attempt.attemptId;
    const begins =
      left &&
      attempt &&
      !answering &&
      (left.previous === attempt.attemptId || !isEqual(left.answers, attempt.answers));
    if (left && !goesOn && !begins) clearJournal(stageId, sceneId);
    this.turn += 1;
    this.stopTimer();
    if (left && (goesOn || begins)) {
      const keepsId = !handedIn && (attempt || isNewId(left.attemptId));
      this.attemptId = keepsId ? left.attemptId : newAttemptId();
      this.previous = begins ? attempt!.attemptId : null;
      this.unsent = true;
      this.answer(left.answers);
      void this.sendDraft();
      return;
    }
    this.unsent = false;
    this.attemptId = attempt?.attemptId ?? newAttemptId();
    this.previous = null;
    if (!attempt || attempt.phase === 'answering') {
      this.answer(attempt?.answers ?? {});
      return;
    }
    if (attempt.phase === 'grading') {
      this.set({ ...INITIAL, status: 'ready', phase: 'grading', answers: attempt.answers });
      this.pollLater();
      return;
    }
    this.set({
      status: 'ready',
      phase: 'reviewing',
      answers: attempt.answers,
      questions: (attempt.questions ?? []) as unknown as QuizQuestion[],
      results: attempt.results ?? [],
      failure: null,
    });
    if (wasGrading) onReviewed();
  }

  /** What this device could not send, unless another account left it. */
  private leftHere(before: QuizJournal | null): QuizJournal | null {
    const left = readJournal(this.options.stageId, this.options.sceneId) ?? before;
    return left && isLearnersOwn(left.learnerKey, this.learner) ? left : null;
  }

  private answer(answers: QuizAnswers): void {
    const phase = isEmpty(answers) ? 'not_started' : 'answering';
    this.set({ ...INITIAL, status: 'ready', phase, answers });
  }

  start(): void {
    this.set({ phase: 'answering' });
  }

  setAnswer(questionId: string, value: string | string[]): void {
    if (this.state.phase !== 'answering') return;
    this.turn += 1;
    this.unsent = true;
    this.set({ answers: { ...this.state.answers, [questionId]: value }, failure: null });
    this.keep();
    this.stopTimer();
    this.timer = setTimeout(() => void this.sendDraft(), DRAFT_DELAY_MS);
  }

  private keep(): void {
    writeJournal(this.options.stageId, this.options.sceneId, {
      attemptId: this.attemptId,
      previous: this.previous,
      answers: this.state.answers,
      learnerKey: this.learner,
    });
  }

  private stopTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * Send the answers given so far. Without a network they stay on this device.
   * `leaving`: let the request outlive the page, which a browser allows only for
   * small ones. A larger one is sent as usual and, if cut off, the next time.
   */
  sendDraft({ leaving = false } = {}): Promise<void> {
    this.stopTimer();
    if (!this.unsent) return Promise.resolve();
    // Another window may have kept its own answers there meanwhile.
    if (leaving) this.keep();
    const write = async () => {
      const { attemptId, previous } = this;
      const { answers, phase } = this.state;
      if (!this.unsent || phase !== 'answering') return;
      const body = { attemptId, previous, answers };
      try {
        const keepalive = leaving && JSON.stringify(body).length < KEEPALIVE_CHARS;
        await quizRuntime.putQuizDraft(this.target(body), { keepalive });
      } catch (error) {
        if (codeOf(error) === 'QUIZ_ATTEMPT_MOVED') {
          // A submission queued behind this draft handles its own conflict.
          if (this.state.phase !== 'answering' || this.state.failure === 'QUIZ_ATTEMPT_MOVED')
            return;
          // These answers are newer than the result that got there first.
          const followed = await this.followLatest();
          if (followed) await write();
          else if (followed === false) await this.adopt(attemptId);
        } else log.warn('The answers could not be saved; they stay on this device:', error);
        return;
      }
      if (this.attemptId !== attemptId || this.state.answers !== answers) return;
      this.unsent = false;
      this.clearArrived(answers);
    };
    return this.enqueue(write);
  }

  /** Not what was answered since, here or in another window. */
  private clearArrived(answers: QuizAnswers): void {
    const { stageId, sceneId } = this.options;
    if (isEqual(readJournal(stageId, sceneId)?.answers, answers)) clearJournal(stageId, sceneId);
  }

  private enqueue(write: () => Promise<void>): Promise<void> {
    const { readFor } = this;
    // The request goes out as whoever is signed in by then: only for the same learner.
    const run = async () => {
      if (readFor === learnerTurn()) await write();
    };
    const quiz = JSON.stringify([this.options.stageId, this.options.sceneId]);
    const next = (writing.get(quiz) ?? Promise.resolve()).then(run);
    const settled = next
      .catch(() => {})
      .then(() => {
        if (writing.get(quiz) === settled) writing.delete(quiz);
      });
    writing.set(quiz, settled);
    return next;
  }

  private target<Body>(body: Body) {
    return { id: this.options.stageId, sceneId: this.options.sceneId, body };
  }

  /** Another tab or device went on with the quiz: show that, and drop what is here. */
  private async adopt(attemptId: string): Promise<void> {
    if (this.closed || this.attemptId !== attemptId) return;
    this.unsent = false;
    clearJournal(this.options.stageId, this.options.sceneId);
    await this.load();
  }

  /**
   * Make the answers here a new attempt after the latest result. False when
   * there is none to follow: another window's draft is never replaced, and this
   * very attempt may have been handed in there with the same answers. Nothing
   * when it could not be read; the answers stay on this device.
   */
  private async followLatest(): Promise<boolean | undefined> {
    const { attemptId } = this;
    try {
      const attempts = await loadQuizAttempts(this.options.stageId);
      const latest = attempts.get(this.options.sceneId);
      if (this.closed || this.attemptId !== attemptId) return false;
      if (!latest || latest.phase === 'answering') return false;
      if (isEqual(latest.answers, this.state.answers)) return false;
      this.follow(latest.attemptId);
      return true;
    } catch (error) {
      log.warn('The quiz could not be read again:', error);
      return undefined;
    }
  }

  /** The answers here become a new attempt, after the one given. */
  private follow(previous: string): void {
    this.previous = previous;
    this.attemptId = newAttemptId();
    this.keep();
  }

  /** Hand in the answers to the questions on the page now. */
  submit(language: string, questions: readonly QuizQuestion[]): Promise<void> {
    if (this.state.phase !== 'answering') return Promise.resolve();
    this.stopTimer();
    this.turn += 1;
    const answers = answersFor(questions, this.state.answers);
    this.set({ phase: 'submitting', answers, failure: null });
    this.unsent = true;
    this.keep();
    const { attemptId, previous } = this;
    return this.change('answering', attemptId, () =>
      quizRuntime.putQuizSubmission(this.target({ attemptId, previous, answers, language })),
    );
  }

  /** Have the model grade what it did not. */
  gradeAgain(): Promise<void> {
    if (this.state.phase !== 'reviewing') return Promise.resolve();
    this.turn += 1;
    this.set({ phase: 'submitting', failure: null });
    const { attemptId } = this;
    return this.change('reviewing', attemptId, () =>
      quizRuntime.putQuizGrading(this.target({ attemptId })),
    );
  }

  private change(
    from: QuizPhase,
    attemptId: string,
    send: () => Promise<QuizAttempt>,
  ): Promise<void> {
    const { turn } = this;
    return this.enqueue(async () => {
      try {
        const attempt = await send();
        // Left, or another account's page by now.
        if (this.closed || turn !== this.turn) return;
        // This very attempt was handed in before with other answers, in another
        // window say. These are not in it: they wait for another go, after it.
        if (from === 'answering' && !isEqual(attempt.answers, this.state.answers)) {
          this.follow(attempt.attemptId);
          this.set({ phase: from, failure: 'QUIZ_ATTEMPT_MOVED' });
          return;
        }
        this.clearArrived(attempt.answers);
        this.show(attempt);
      } catch (error) {
        if (turn !== this.turn) return;
        const code = codeOf(error);
        if (code === 'QUIZ_ATTEMPT_MOVED') {
          const followed = from !== 'reviewing' && (await this.followLatest());
          if (turn !== this.turn) return;
          if (followed === false) return this.adopt(attemptId);
          this.set({ phase: from, failure: code });
          return;
        }
        log.warn('The quiz could not be handed in:', error);
        this.set({ phase: from, failure: code });
      }
    });
  }

  /** Take the quiz again. The Runtime hears of it with the first answer. */
  startOver(): void {
    if (this.state.phase !== 'reviewing') return;
    this.turn += 1;
    this.previous = this.attemptId;
    this.attemptId = newAttemptId();
    this.answer({});
  }

  private pollLater(): void {
    this.stopTimer();
    if (this.closed) return;
    this.timer = setTimeout(() => void this.refresh(), GRADING_POLL_MS);
  }

  /** The page is left: what is unsent goes now. */
  close(): void {
    void this.sendDraft({ leaving: true });
    this.turn += 1;
    this.closed = true;
    this.stopTimer();
  }
}

const codeOf = (error: unknown): string => (error instanceof RuntimeApiError ? error.code : '');

/** A UUID, also where the page is not served over HTTPS and `randomUUID` is missing. */
function newAttemptId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [8, 12, 16, 20, 32].map((end, i) => hex.slice([0, 8, 12, 16, 20][i], end)).join('-');
}

const isNewId = (id: string) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);

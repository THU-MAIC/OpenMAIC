/**
 * The quizzes of a course, for whoever may read it. What an attempt is and how
 * it moves on is decided in `lib/server/quizzes/`.
 */
import type { Queryable } from '@openmaic/storage/document/pg';

import type { QuizAttempt } from '@/runtime/contract';
import { json, refuse, type ErrorResult, type OperationHandler } from '@/runtime/server/handler';
import { CourseReadTooLargeError } from '@/lib/persistence/owner-bound-document-store';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { gradeInBackground } from '@/lib/server/quizzes/grade';
import {
  QuizAnswerMissingError,
  QuizAttemptMovedError,
  QuizChangedError,
  readQuizAttempts,
  regradeQuiz,
  saveQuizDraft,
  submitQuiz,
  type Handled,
  type QuizAttemptView,
} from '@/lib/server/quizzes/store';

import { commonRefusal, unstorable } from './owner-command';

const shown = (attempt: QuizAttemptView) =>
  json<'putQuizDraft'>(200, attempt as unknown as QuizAttempt);

const unstorableAnswers = (sceneId: string, answers: Record<string, string | string[]> = {}) =>
  unstorable(sceneId, ...Object.entries(answers).flat(2));

function refusalOf(error: unknown): ErrorResult {
  if (error instanceof QuizAttemptMovedError) {
    return refuse(409, 'QUIZ_ATTEMPT_MOVED', error.message);
  }
  if (error instanceof QuizChangedError) return refuse(409, 'QUIZ_CHANGED', error.message);
  if (error instanceof QuizAnswerMissingError) return refuse(400, 'INVALID_ANSWER', error.message);
  if (error instanceof CourseReadTooLargeError) {
    const message = `The runtime loads at most ${error.maxBytes} bytes of a course at once`;
    return refuse(413, 'COURSE_TOO_LARGE', message);
  }
  const refusal = commonRefusal(error);
  if (!refusal) throw error;
  return refusal;
}

/** Answer how the attempt stands; the model starts on what is left of it. */
async function handled(principal: OwnerPrincipal, courseId: string, change: Promise<Handled>) {
  try {
    const { attempt, work } = await change;
    if (work) void gradeInBackground(principal.ownerId, courseId, work);
    return shown(attempt);
  } catch (error) {
    return refusalOf(error);
  }
}

export const listQuizAttempts: OperationHandler<'listQuizAttempts'> = async ({
  caller,
  params,
}) => {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  try {
    const db = pool as unknown as Queryable;
    const attempts = await readQuizAttempts(db, caller.principal, params.id!);
    return json(200, { attempts: attempts as unknown as QuizAttempt[] });
  } catch (error) {
    return refusalOf(error);
  }
};

export const putQuizDraft: OperationHandler<'putQuizDraft'> = async ({ caller, params, body }) => {
  const refused = unstorableAnswers(params.sceneId!, body.answers);
  if (refused) return refused;
  try {
    return shown(await saveQuizDraft(caller.principal, params.id!, params.sceneId!, body));
  } catch (error) {
    return refusalOf(error);
  }
};

export const putQuizSubmission: OperationHandler<'putQuizSubmission'> = async ({
  caller,
  params,
  body,
}) =>
  unstorableAnswers(params.sceneId!, body.answers) ??
  handled(
    caller.principal,
    params.id!,
    submitQuiz(caller.principal, params.id!, params.sceneId!, body),
  );

export const putQuizGrading: OperationHandler<'putQuizGrading'> = async ({
  caller,
  params,
  body,
}) =>
  unstorableAnswers(params.sceneId!) ??
  handled(
    caller.principal,
    params.id!,
    regradeQuiz(caller.principal, params.id!, params.sceneId!, body.attemptId),
  );

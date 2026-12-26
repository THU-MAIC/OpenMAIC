/**
 * The quizzes of a course, as one learner takes them.
 *
 * A quiz is a page of the course; what is kept here is the caller's latest
 * attempt at each. The client names an attempt with an id of its own and says
 * which attempt it follows, so every write can be repeated safely, and a write
 * from a page that is behind is refused instead of undoing newer work.
 */
import { Type, type Static } from 'typebox';

const AttemptId = Type.String({
  minLength: 1,
  maxLength: 4096,
  description:
    'A new attempt has a UUID the client makes, in lower case. An attempt begun in an earlier version has another id, and goes on under it.',
});

/** Enough for an essay; the model reads all of it. */
export const MAX_ANSWER_CHARS = 10_000;

const Answer = Type.Union([
  Type.String({ maxLength: MAX_ANSWER_CHARS }),
  Type.Array(Type.String({ maxLength: MAX_ANSWER_CHARS }), { maxItems: 100 }),
]);

export const QuizResult = Type.Object({
  questionId: Type.String(),
  status: Type.Union(
    [Type.Literal('correct'), Type.Literal('incorrect'), Type.Literal('ungraded')],
    {
      description:
        'ungraded: the model did not grade it. It has no score, and can be graded again.',
    },
  ),
  earned: Type.Number({ minimum: 0, description: 'Points. 0 for an ungraded question.' }),
  comment: Type.Optional(Type.String({ description: 'What the model says about the answer.' })),
  errorCode: Type.Optional(
    Type.String({ description: 'Why it is ungraded, where a cause is known.' }),
  ),
});
export type QuizResult = Static<typeof QuizResult>;

export const QuizAttempt = Type.Object({
  sceneId: Type.String({ description: 'The page of the quiz.' }),
  attemptId: Type.String(),
  phase: Type.Union([Type.Literal('answering'), Type.Literal('grading'), Type.Literal('graded')], {
    description: 'grading: handed in, and the model reads the written answers.',
  }),
  answers: Type.Record(Type.String(), Type.Union([Type.String(), Type.Array(Type.String())])),
  questions: Type.Optional(
    Type.Array(Type.Record(Type.String(), Type.Unknown()), {
      description:
        'Once graded: the questions that were answered, as the course format (`@openmaic/dsl`) defines them. The course may have changed since.',
    }),
  ),
  results: Type.Optional(
    Type.Array(QuizResult, { description: 'Once graded, in the order of `questions`.' }),
  ),
  updatedAt: Type.Number({ description: 'Milliseconds since 1970.' }),
});
export type QuizAttempt = Static<typeof QuizAttempt>;

export const QuizAttempts = Type.Object({
  attempts: Type.Array(QuizAttempt, {
    description: 'The latest attempt at each quiz that was begun.',
  }),
});
export type QuizAttempts = Static<typeof QuizAttempts>;

const attemptFields = {
  attemptId: AttemptId,
  previous: Type.Union([Type.String(), Type.Null()], {
    description: 'The attempt a new one follows, as last read; null when there was none.',
  }),
  answers: Type.Record(Type.String(), Answer, {
    description:
      'By question id: the value of the chosen option, a list of them where several may be right, or the text written.',
  }),
};

export const PutQuizDraftBody = Type.Object(attemptFields);
export type PutQuizDraftBody = Static<typeof PutQuizDraftBody>;

export const PutQuizSubmissionBody = Type.Object({
  ...attemptFields,
  language: Type.Optional(
    Type.String({
      maxLength: 35,
      pattern: '^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$',
      description:
        'The language tag of the comments on written answers. Without it, they are in the language of the question.',
    }),
  ),
});
export type PutQuizSubmissionBody = Static<typeof PutQuizSubmissionBody>;

export const PutQuizGradingBody = Type.Object({ attemptId: AttemptId });
export type PutQuizGradingBody = Static<typeof PutQuizGradingBody>;

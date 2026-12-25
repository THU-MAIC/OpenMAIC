export interface QuizQuestion {
  answer: number;
}

export interface QuizJudgement {
  ok: boolean;
  score: number;
  total: number;
  wrong: number[];
  feedback?: string;
}

/** A learner must select one available option for every question. Correctness is scored separately. */
export function isCompleteQuizSubmission(
  questions: readonly { options: readonly string[] }[],
  answers: unknown,
): answers is number[] {
  return (
    Array.isArray(answers) &&
    answers.length === questions.length &&
    questions.every(
      (question, i) =>
        Number.isInteger(answers[i]) && answers[i] >= 0 && answers[i] < question.options.length,
    )
  );
}

export function judgeQuiz(
  questions: readonly QuizQuestion[],
  answers: readonly number[],
): QuizJudgement {
  const wrong: number[] = [];
  questions.forEach((question, index) => {
    if (answers[index] !== question.answer) wrong.push(index);
  });
  const total = questions.length;
  const score = total - wrong.length;
  const ok = total > 0 && wrong.length === 0;
  return {
    ok,
    score,
    total,
    wrong,
    ...(ok || total === 0
      ? {}
      : { feedback: `第 ${wrong.map((index) => index + 1).join('、')} 题未答对` }),
  };
}

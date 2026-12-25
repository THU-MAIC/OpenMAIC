/**
 * How the user answered an `ask_user` question.
 *
 * The answer becomes an ordinary user message, whose text is what the model
 * reads; the server words it (`question-answer-text.ts`) and keeps how it was
 * given on the message:
 *
 *  - `option`: the user picked one or more of the question's options;
 *  - `free_text`: the user wrote some or all of the answer (an open question,
 *    or the free-text row, with or without canned picks beside it);
 *  - `auto_confirm`: the answer form's countdown sent the recommended option
 *    for a user who did not respond (`question-auto-confirm-state.ts`).
 *
 * The question is named by the seq of its `user_question` event, which is the
 * id its card already carries (`ChatNode.key` is `e<seq>`).
 */

export type QuestionAnswerSource = 'option' | 'free_text' | 'auto_confirm';

export interface QuestionAnswer {
  /** The event seq of the `user_question` event being answered. */
  questionSeq: number;
  source: QuestionAnswerSource;
  /** The `ask_user` option ids the answer contains, in the question's order. */
  optionIds?: string[];
  /** What the user wrote, without the labels of the options beside it. */
  written?: string;
}

/**
 * Send an answer as a user message: its text, and how it was given. Resolves
 * whether the send was accepted.
 */
export type QuestionAnswerHandler = (text: string, answer?: QuestionAnswer) => Promise<boolean>;

/** The event seq a question card's key names, or null for a key that is not one. */
export function questionSeqOf(nodeKey: string): number | null {
  const match = /^e([1-9]\d*)$/.exec(nodeKey);
  if (!match) return null;
  const seq = Number(match[1]);
  return Number.isSafeInteger(seq) ? seq : null;
}

/**
 * The provenance for an answer to the question whose card key is `nodeKey`, or
 * undefined when the key names no event (nothing is sent then).
 */
export function questionAnswerFor(
  nodeKey: string,
  source: QuestionAnswerSource,
  optionIds: readonly string[] = [],
  written = '',
): QuestionAnswer | undefined {
  const questionSeq = questionSeqOf(nodeKey);
  if (questionSeq === null) return undefined;
  return {
    questionSeq,
    source,
    ...(optionIds.length ? { optionIds: [...optionIds] } : {}),
    ...(written ? { written } : {}),
  };
}

/**
 * The answer a text typed in the chat box gives while a question waits; with no
 * open question the text is not an answer.
 */
export function composerAnswerFor(
  pending: { readonly key: string } | null,
  text: string,
): QuestionAnswer | undefined {
  return pending ? questionAnswerFor(pending.key, 'free_text', [], text.trim()) : undefined;
}

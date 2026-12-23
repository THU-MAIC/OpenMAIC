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
 * id its card already carries (`ChatNode.key` is `e<seq>`). The shape matches
 * `AgentSessionQuestionAnswer` in `@openmaic/storage`, and
 * `decodeQuestionAnswer` is the route's strict check of the wire value.
 */

export const QUESTION_ANSWER_SOURCES = ['option', 'free_text', 'auto_confirm'] as const;

export type QuestionAnswerSource = (typeof QUESTION_ANSWER_SOURCES)[number];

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

/** An `ask_user` option id may not be longer than this on the wire. */
export const QUESTION_ANSWER_OPTION_ID_MAX = 200;
/** How many option ids one answer may name. */
export const MAX_QUESTION_ANSWER_OPTIONS = 50;

const QUESTION_ANSWER_FIELDS = new Set(['questionSeq', 'source', 'optionIds']);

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

/**
 * Validate a wire value. `undefined` (an older client, or a message that is
 * not an answer) decodes to no provenance; anything else must be exactly the
 * shape above, or it is reported invalid (the route then drops it).
 */
export function decodeQuestionAnswer(
  value: unknown,
): { ok: true; answer?: QuestionAnswer } | { ok: false; error: string } {
  if (value === undefined) return { ok: true };
  const invalid = (detail: string) => ({ ok: false as const, error: `questionAnswer ${detail}` });
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return invalid('must be an object');
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((field) => !QUESTION_ANSWER_FIELDS.has(field))) {
    return invalid('has unknown fields');
  }
  const { questionSeq, source, optionIds } = record;
  if (typeof questionSeq !== 'number' || !Number.isSafeInteger(questionSeq) || questionSeq < 1) {
    return invalid('questionSeq must be a positive integer');
  }
  if (
    typeof source !== 'string' ||
    !(QUESTION_ANSWER_SOURCES as readonly string[]).includes(source)
  ) {
    return invalid('source is not supported');
  }
  if (
    optionIds !== undefined &&
    (!Array.isArray(optionIds) ||
      optionIds.length > MAX_QUESTION_ANSWER_OPTIONS ||
      optionIds.some(
        (id) => typeof id !== 'string' || !id || id.length > QUESTION_ANSWER_OPTION_ID_MAX,
      ) ||
      new Set(optionIds).size !== optionIds.length)
  ) {
    return invalid('optionIds must be distinct non-empty strings');
  }
  const ids = (optionIds ?? []) as string[];
  // A picked or auto-confirmed answer names what was picked; the countdown
  // only ever sends the one recommended option.
  if (source === 'option' && ids.length === 0) return invalid('option needs optionIds');
  if (source === 'auto_confirm' && ids.length !== 1) {
    return invalid('auto_confirm needs exactly one optionId');
  }
  return {
    ok: true,
    answer: {
      questionSeq,
      source: source as QuestionAnswerSource,
      ...(ids.length ? { optionIds: ids } : {}),
    },
  };
}

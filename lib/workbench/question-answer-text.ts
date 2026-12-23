/**
 * The message an answer to an `ask_user` question becomes, by one set of rules
 * for the answer form in the browser and the server's answer command.
 */
import { defaultWorkbenchTranslator, type WorkbenchTranslator } from '@/lib/i18n/workbench';

/**
 * The option id the agent uses for its own free-text choice (`ask_user`'s
 * schema says so). That option IS the form's "other…" row — with the agent's
 * label — rather than a second free-text row beside it. Matched on the id,
 * never on wording.
 */
export const FREE_TEXT_OPTION_ID = 'other';

/**
 * Whether an option is the agent's free-text choice. Its label is a prompt to
 * write, never an answer: every surface (the form, the preview's form, the
 * transcript card) routes it to text entry through this one rule.
 */
export function isFreeTextOption(id: string): boolean {
  return id === FREE_TEXT_OPTION_ID;
}

/**
 * How several picked labels become one message. Locale-scoped: the answer lands
 * in the user's own bubble, so it reads with the CJK enumeration comma in
 * Chinese and "A, B" elsewhere.
 */
export function multiAnswerSeparator(t: WorkbenchTranslator): string {
  return t('workbench.question.multiAnswerSeparator');
}

/**
 * The message these picks send.
 *
 * ENVELOPE ORDER for the canned labels (the agent listed them in the order it
 * wants them read), and the written answer always last — the same place its row
 * sits in the list. An empty string means "nothing to send", which is exactly
 * the condition submit is disabled on: an unpicked question, or the "other" box
 * with a blank answer.
 */
export function formAnswerText(input: {
  mode: 'open' | 'single' | 'multi';
  options: readonly { readonly id: string; readonly label: string }[];
  picks: { readonly picked: readonly string[]; readonly otherPicked: boolean };
  otherText: string;
  openText: string;
  t?: WorkbenchTranslator;
}): string {
  const { mode, options, picks, otherText, openText, t = defaultWorkbenchTranslator } = input;
  if (mode === 'open') return openText.trim();
  const labels = options.filter((o) => picks.picked.includes(o.id)).map((o) => o.label);
  const written = picks.otherPicked ? otherText.trim() : '';
  // Single choice can only ever produce one part, so one join serves both modes.
  return (written ? [...labels, written] : labels).join(multiAnswerSeparator(t));
}

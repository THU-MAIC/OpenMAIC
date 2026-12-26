import type { Locale } from './types';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** A host's own sentences, by locale and error code (see `I18nProvider`). */
export type ErrorSentences = Partial<Record<Locale, Readonly<Record<string, string>>>>;

/**
 * The i18next namespace the host's sentences are in: the loader of the locale
 * files writes whole groups of the default one, and would replace them there.
 */
export const HOST_ERRORS_NAMESPACE = 'hostErrors';

/**
 * The sentence of `code` in one group. A locale without it has none: the
 * screen's own sentence is then in the reader's language, which i18next's
 * fallback to another locale would not be.
 */
export function sentenceOf(
  t: Translate,
  group: string,
  code: string | undefined,
): string | undefined {
  if (!code || !/^[A-Z][A-Z0-9_]*$/.test(code)) return undefined;
  return t(`${group}${code}`, { defaultValue: '', fallbackLng: false }) || undefined;
}

/** Whether the server refused because it does not know who asks: a sign-in that ended. */
export const isSignedOut = (code: string | null | undefined): boolean =>
  code === 'INVALID_CREDENTIAL' || code === 'UNAUTHENTICATED';

/** The sentence the host of this installation gave for `code`, if any. */
export function hostErrorText(t: Translate, code: string | undefined): string | undefined {
  return sentenceOf(t, `${HOST_ERRORS_NAMESPACE}:`, code);
}

/**
 * What the user is told about a failure: the host's sentence for its code, or
 * the one of `errors` in the locale files (for the codes
 * `runtime/contract/schema/error-codes.ts` lists), or `fallbackKey`, the
 * calling screen's own general sentence, for a code without one and for a
 * failure without a code, such as a lost connection. The error's own message
 * is never the sentence: it belongs under technical details or in the console.
 */
export function errorText(
  t: Translate,
  code: string | undefined,
  fallbackKey: string,
  fallbackValues?: Record<string, string | number>,
): string {
  const known = isSignedOut(code) ? 'UNAUTHENTICATED' : code;
  return (
    hostErrorText(t, code) ?? sentenceOf(t, 'errors.', known) ?? t(fallbackKey, fallbackValues)
  );
}

/**
 * What the user is told about a failure: the sentence of its code (`errors` in
 * the locale files, for the codes `runtime/contract/schema/error-codes.ts`
 * lists), or `fallbackKey`, the calling screen's own general sentence, for a
 * code without one, such as a host's, and for a failure without a code, such
 * as a lost connection. The error's own message is never the sentence: it
 * belongs under technical details or in the console.
 */
export function errorText(
  t: (key: string, options?: Record<string, unknown>) => string,
  code: string | undefined,
  fallbackKey: string,
  fallbackValues?: Record<string, string | number>,
): string {
  const sentence =
    code && /^[A-Z][A-Z0-9_]*$/.test(code) ? t(`errors.${code}`, { defaultValue: '' }) : '';
  return sentence || t(fallbackKey, fallbackValues);
}

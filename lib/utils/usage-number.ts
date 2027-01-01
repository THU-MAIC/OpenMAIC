/**
 * A count for the usage page, short and in the reader's own writing: the compact
 * form uses the reader's locale unit (for example, 2.38M in English), and below
 * the language's first unit the whole number is shown.
 */
export function formatUsageNumber(n: number, locale: string): string {
  const parts = new Intl.NumberFormat(locale, {
    notation: 'compact',
    maximumSignificantDigits: 3,
  }).formatToParts(n);
  if (!parts.some((part) => part.type === 'compact')) {
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(n);
  }
  return parts
    .map(({ type, value }) => (type === 'compact' && locale.startsWith('zh') ? ` ${value}` : value))
    .join('');
}

import zh from '@/lib/i18n/locales/zh-CN.json';

// The Chinese outline planner often uses the Guided project label as a
// heading. On a new coding page, keep the product name independent of mode.
export function codingPageTitle(title: string, topic?: string): string {
  const label = zh.generation.pblSubtypeProject;
  if (typeof title !== 'string' || !title.includes(label)) return title;

  // Handle full-width punctuation around the localized heading as well as ASCII.
  const product = (text?: string) =>
    typeof text === 'string'
      ? text
          .replaceAll(`\uFF08${label}\uFF09`, '')
          .replaceAll(`(${label})`, '')
          .replaceAll(`\u3010${label}\u3011`, '')
          .replaceAll(`${label}\uFF1A`, '')
          .replaceAll(`${label}:`, '')
          .replaceAll(label, '')
          .replace(/^[\s:\uFF1A\u00B7\u2014-]+|[\s:\uFF1A\u00B7\u2014-]+$/g, '')
      : '';
  return product(title) || product(topic) || zh.generation.pblConfigSummary;
}

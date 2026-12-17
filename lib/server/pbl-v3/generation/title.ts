import zh from '@/lib/i18n/locales/zh-CN.json';

// The Chinese outline planner often uses the Guided project label as a
// heading. On a new coding page, keep the product name independent of mode.
export function codingPageTitle(title: string, topic?: string): string {
  const label = zh.generation.pblSubtypeProject;
  if (typeof title !== 'string' || !title.includes(label)) return title;

  const product = (text?: string) =>
    typeof text === 'string'
      ? text
          .replaceAll(`（${label}）`, '')
          .replaceAll(`(${label})`, '')
          .replaceAll(`【${label}】`, '')
          .replaceAll(`${label}：`, '')
          .replaceAll(`${label}:`, '')
          .replaceAll(label, '')
          .replace(/^[\s:：·—-]+|[\s:：·—-]+$/g, '')
      : '';
  return product(title) || product(topic) || zh.generation.pblConfigSummary;
}

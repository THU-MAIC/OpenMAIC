import { expect, it } from 'vitest';
import { createHeadlineReader } from '@/lib/agent/runtime/thinking-headline';

it.each([
  ['zh-CN', '比较 tasks[0]', 'Select an item'],
  ['zh-TW', '選取第一項', '項目を選ぶ'],
  ['en-US', 'Check task IDs', '空のタスクを確認'],
  ['ja-JP', '入力確認', 'Empty items'],
  ['ja-JP', 'リストを確認', '빈 항목'],
  ['ko-KR', '빈 항목 확인', 'Empty items'],
  ['ru-RU', 'Проверка списка', 'Check tasks'],
  ['ar-SA', 'مراجعة القائمة', 'Check tasks'],
  ['pt-BR', 'Verificar itens', '項目を確認'],
  ['fr-FR', 'Vérifier les tâches', '检查 tasks[0]'],
  ['de-DE', 'Einträge prüfen', 'Список задач'],
  ['es-MX', 'Revisar la lista', '检查列表'],
  ['vi-VN', 'Kiểm tra danh sách', '빈 항목'],
])('keeps matching titles and drops only clearly mismatched headings (%s)', (locale, good, bad) => {
  const read = (title: string) => createHeadlineReader(locale)('[[topic:' + title + ']]Answer');
  expect(read(good)).toEqual({ headline: { text: good, locale }, rest: 'Answer' });
  expect(read(bad)).toEqual({ rest: 'Answer' });
});

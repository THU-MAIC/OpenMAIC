import { fromMarkdown } from 'mdast-util-from-markdown';
import { expect, it } from 'vitest';
import { remarkTeachingParagraphs } from '@/lib/pbl/v3/teaching-paragraphs';

it('adds reading breaks without changing text, link targets, or a following code block', () => {
  const sentence = '可以先查看编号对应的是哪一项，然后决定要删除什么。';
  const root = fromMarkdown(
    `先看[当前任务](#pbl-task)。${sentence.repeat(16)}最后运行测试。\n\n\`\`\`python\nprint("hello")\n\`\`\``,
  );
  const original = structuredClone(root);
  remarkTeachingParagraphs()(root);
  const inline = (tree: typeof root) =>
    tree.children.flatMap((p) => (p.type === 'paragraph' ? p.children : []));
  const words = (tree: typeof root) =>
    inline(tree)
      .map((p) => (p.type === 'text' ? p.value : p.type))
      .join('');
  expect(root.children.length).toBeGreaterThan(original.children.length);
  expect(words(root)).toBe(words(original));
  expect(inline(root).filter((p) => p.type === 'link')).toEqual(
    inline(original).filter((p) => p.type === 'link'),
  );
  expect(root.children.at(-1)).toEqual(original.children.at(-1));
});

it('leaves short explanations, lists, and uninterrupted literals alone', () => {
  for (const text of ['A short answer.', '1. first\n2. second', 'identifier'.repeat(80)]) {
    const root = fromMarkdown(text);
    const original = structuredClone(root);
    remarkTeachingParagraphs()(root);
    expect(root).toEqual(original);
  }
});

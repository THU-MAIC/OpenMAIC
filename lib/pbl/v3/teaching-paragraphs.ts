import type { fromMarkdown } from 'mdast-util-from-markdown';
import { textUnits } from '@/lib/video-export/text-units';

type Root = ReturnType<typeof fromMarkdown>;
type Paragraph = Extract<Root['children'][number], { type: 'paragraph' }>;
type Inline = Paragraph['children'][number];

// This only affects the spacing of exceptionally long, uninterrupted teaching prose.
// Keep links, inline examples, code blocks, definitions and the narration source intact.
const paragraphUnits = 150;
const sentences =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('und', { granularity: 'sentence' })
    : null;

function inlineText(part: Inline): string {
  if ('value' in part) return part.value;
  if ('children' in part) return part.children.map(inlineText).join('');
  return '';
}

export function remarkTeachingParagraphs() {
  return (root: Root) => {
    if (!sentences) return;
    root.children = root.children.flatMap((node): Root['children'] => {
      if (
        node.type !== 'paragraph' ||
        textUnits(node.children.map(inlineText).join('')) <= paragraphUnits
      )
        return [node];
      const paragraphs: Paragraph[] = [];
      let children: Inline[] = [];
      let length = 0;
      for (const part of node.children) {
        if (part.type !== 'text') {
          children.push(part);
          length += textUnits(inlineText(part));
          continue;
        }
        for (const { segment, index } of sentences.segment(part.value)) {
          // Within one text node, each segment after the first follows a complete
          // sentence. Inline markup can interrupt a sentence, so don't break there.
          if (index > 0 && length >= paragraphUnits) {
            paragraphs.push({ type: 'paragraph', children });
            children = [];
            length = 0;
          }
          children.push({ type: 'text', value: segment });
          length += textUnits(segment);
        }
      }
      if (!paragraphs.length) return [node];
      paragraphs.push({ type: 'paragraph', children });
      return paragraphs;
    });
  };
}

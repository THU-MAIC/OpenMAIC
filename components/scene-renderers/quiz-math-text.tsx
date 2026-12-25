'use client';

import { memo, useMemo } from 'react';
import { cn } from '@/lib/utils';
import { renderQuizMathText } from '@/lib/quiz/math-text';

/**
 * Quiz text with its math typeset: the prose as text, each formula as the
 * KaTeX markup `renderQuizMathText` renders it to. Where the text holds no
 * math it is the text itself.
 *
 * One component for every surface that shows quiz text — the classroom's quiz
 * page, and a quiz thumbnail. A thumbnail loads it on demand, so it stays a
 * small module of its own: it is what brings the typesetter in.
 */
const QuizMathText = memo(function QuizMathText({
  text,
  className,
  allowDisplayMode = false,
}: {
  text: string;
  className?: string;
  allowDisplayMode?: boolean;
}) {
  const segments = useMemo(() => renderQuizMathText(text), [text]);
  if (segments.length === 1 && segments[0].type === 'text') {
    return <span className={className}>{segments[0].value}</span>;
  }

  return (
    <span className={className}>
      {segments.map((segment, index) => {
        if (segment.type === 'text') {
          return <span key={index}>{segment.value}</span>;
        }

        return (
          <span
            key={index}
            className={cn(
              allowDisplayMode && segment.displayMode
                ? 'block my-1 overflow-x-auto [&_.katex-display]:!my-0'
                : 'inline-block align-baseline [&_.katex-display]:!my-0',
            )}
            dangerouslySetInnerHTML={{ __html: segment.html }}
          />
        );
      })}
    </span>
  );
});

export default QuizMathText;
export { QuizMathText };

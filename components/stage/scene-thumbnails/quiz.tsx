'use client';

import { Component, lazy, Suspense, type ReactNode } from 'react';
import { CircleQuestionMark } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { QuizQuestion } from '@/lib/types/stage';
import type { SceneThumbnailSlotProps } from './types';

/** The options a quiz thumbnail shows: the 2×2 grid its mockup draws. */
const MAX_OPTIONS = 4;

/**
 * The quiz text typesetter, the classroom's own, loaded only for a thumbnail
 * whose text may hold math (`mayHoldMath`): it is what brings KaTeX in, and
 * the library pages do not otherwise load it.
 */
const QuizMathText = lazy(() => import('@/components/scene-renderers/quiz-math-text'));

/**
 * Whether quiz text may hold math. Whatever the typesetter can typeset carries
 * an explicit delimiter (`$`, `\(`, `\[`), a LaTeX command, or an equation
 * sign. A superset on purpose — the typesetter decides what really is math —
 * so that plain text never loads it, and math is never left as its source.
 */
export function mayHoldMath(text: string): boolean {
  return /\\[a-zA-Z[\(]|(?:^|[^\\])\$|[=<>≤≥≈^_]/.test(text);
}

/**
 * Quiz text: as written until the typesetter has loaded, then with its math
 * typeset, as the quiz page shows it — and as written again if it fails to
 * load.
 */
function QuizText({ text }: { readonly text: string }) {
  if (!mayHoldMath(text)) return text;
  return (
    <TypesetterBoundary text={text}>
      <Suspense fallback={text}>
        <QuizMathText text={text} />
      </Suspense>
    </TypesetterBoundary>
  );
}

/**
 * Keeps a failed typesetter to the text as written. The typesetter is loaded on
 * demand, and a chunk can fail to load — offline, or after a release replaced
 * it. A thumbnail is on every course card, so that must not be what takes the
 * page down: the formula stays in its source form.
 */
class TypesetterBoundary extends Component<
  { readonly text: string; readonly children: ReactNode },
  { readonly failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.text : this.props.children;
  }
}

/**
 * The first question a quiz thumbnail can show: the first one that has text.
 * A quiz just inserted in the editor has none yet, or a placeholder without.
 *
 * Read by its runtime shape: a thumbnail sits on every card and rail, and
 * stored quiz content is checked only loosely (its questions need only be a
 * list).
 */
function firstAskedQuestion(questions: unknown): QuizQuestion | null {
  if (!Array.isArray(questions)) return null;
  return (
    questions.find(
      (question: QuizQuestion) =>
        typeof question?.question === 'string' && question.question.trim().length > 0,
    ) ?? null
  );
}

/**
 * An option's label, and the key that badges it: its selection key ("A", "B",
 * …) when it is short enough to be one, else its position in the question.
 *
 * An option may be a plain string — what a model sometimes writes where the
 * contract asks for `{ value, label }`. Both are stored, and the classroom's
 * other readers accept both, so this does too.
 */
function optionParts(
  option: unknown,
  index: number,
): { readonly key: string; readonly label: string } {
  const letter = String.fromCharCode(65 + index);
  if (typeof option === 'string') return { key: letter, label: option };
  const record =
    typeof option === 'object' && option !== null ? (option as Record<string, unknown>) : {};
  const value = typeof record.value === 'string' ? record.value.trim() : '';
  const label = typeof record.label === 'string' ? record.label : '';
  return { key: value.length > 0 && value.length <= 2 ? value.toUpperCase() : letter, label };
}

/**
 * A quiz scene's thumbnail: its first question — the text, and the options to
 * pick from — on the orange surface the quiz mockup uses. A picture of the
 * page, never the page itself: text to read — its math typeset, as the quiz
 * page typesets it — and nothing to answer with.
 *
 * Until the scene has a question to show, and whenever the tile is
 * {@link SceneThumbnailSlotProps.compact}, the generic mockup stands in. So it
 * does in a tile too narrow to read a question in (a phone's course row): the
 * tile's own width decides, whichever surface draws it.
 */
export function QuizSceneThumbnail({ scene, compact }: SceneThumbnailSlotProps<'quiz'>) {
  const question = firstAskedQuestion(scene.content?.questions);
  if (compact || !question) return <QuizMockup />;
  const options = (Array.isArray(question.options) ? question.options : []).slice(0, MAX_OPTIONS);
  const text = question.question.trim();
  return (
    <div className="@container h-full w-full">
      <div className="h-full w-full @min-[120px]:hidden">
        <QuizMockup />
      </div>
      <div
        aria-hidden="true"
        className="relative hidden h-full w-full flex-col justify-center gap-1.5 overflow-hidden bg-gradient-to-br from-orange-50 to-amber-50 p-2 text-orange-950 @min-[120px]:flex dark:from-orange-950/30 dark:to-amber-950/20 dark:text-orange-50"
      >
        <CircleQuestionMark className="absolute right-1.5 top-1.5 size-3.5 text-orange-300 dark:text-orange-700/70" />
        <p className="line-clamp-2 pr-4 text-[11px] font-semibold leading-snug text-orange-900/85 @min-[260px]:text-[13px] dark:text-orange-100/85">
          <QuizText text={text} />
        </p>
        {options.length > 0 ? (
          // The option grid needs the width to be legible; narrower tiles (a stacked
          // folder tile's rear covers) show the question alone.
          <div className="hidden grid-cols-2 gap-1 @min-[150px]:grid">
            {options.map((option: unknown, index) => {
              const { key, label } = optionParts(option, index);
              return (
                <div
                  key={index}
                  className="flex h-4 min-w-0 items-center gap-1 rounded border border-orange-200/60 bg-white/70 px-1 dark:border-orange-800/30 dark:bg-white/5"
                >
                  <span
                    className={cn(
                      'flex h-3 w-3 shrink-0 items-center justify-center text-[8px] font-bold',
                      // Radio for one answer, checkbox for several: the shape the page asks with.
                      question.type === 'multiple' ? 'rounded-[3px]' : 'rounded-full',
                      'bg-orange-100 text-orange-700 dark:bg-orange-900/50 dark:text-orange-300',
                    )}
                  >
                    {key}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[9px] leading-tight text-orange-900/70 @min-[260px]:text-[11px] dark:text-orange-100/70">
                    <QuizText text={label} />
                  </span>
                </div>
              );
            })}
          </div>
        ) : (
          // A text question: the field its answer goes into.
          <div className="hidden h-4 rounded border border-dashed border-orange-300/70 @min-[150px]:block dark:border-orange-700/50" />
        )}
      </div>
    </div>
  );
}

/**
 * A quiz page before it has a question, or where its text would not be read:
 * a question bar over a 2×2 option grid, one option picked.
 */
function QuizMockup() {
  return (
    <div className="flex h-full w-full flex-col bg-gradient-to-br from-orange-50 to-amber-50 p-2 dark:from-orange-950/30 dark:to-amber-950/20">
      <div className="mb-1.5 h-1.5 w-4/5 rounded-full bg-orange-200/70 dark:bg-orange-700/30" />
      <div className="grid flex-1 grid-cols-2 gap-1">
        {[0, 1, 2, 3].map((i) => (
          <div
            key={i}
            className={cn(
              'flex items-center gap-1 rounded px-1',
              i === 1
                ? 'border border-orange-300/50 bg-orange-400/20 dark:border-orange-600/30 dark:bg-orange-500/20'
                : 'border border-orange-100/60 bg-white/60 dark:border-orange-800/20 dark:bg-white/5',
            )}
          >
            <div
              className={cn(
                'h-1.5 w-1.5 shrink-0 rounded-full',
                i === 1
                  ? 'bg-orange-400 dark:bg-orange-500'
                  : 'bg-orange-200 dark:bg-orange-700/50',
              )}
            />
            <div
              className={cn(
                'h-1 flex-1 rounded-full',
                i === 1
                  ? 'bg-orange-300/60 dark:bg-orange-600/40'
                  : 'bg-orange-100/80 dark:bg-orange-800/30',
              )}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

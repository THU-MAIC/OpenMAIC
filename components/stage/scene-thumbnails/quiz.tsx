'use client';

import { Component, lazy, Suspense, type ReactNode } from 'react';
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
 * The heading type of the quiz and project covers: a serif, as the headings of
 * the course library's rendered covers mostly are. The Latin face is the one
 * the app already declares for slides, whose files load only where it is
 * used; Chinese falls to the system's serif, because the app's Chinese serif
 * face is one whole-file download — too heavy for a thumbnail to bring onto a
 * library page.
 */
const HEADING_TYPE =
  "[font-family:'Source_Serif_4',Georgia,'Times_New_Roman','Songti_SC',STSong,SimSun,'Noto_Serif_CJK_SC',serif]";

/** The marks of a page of the library's covers: a short accent under the heading, a hairline under that. */
const HEADING_RULE =
  'mt-1 h-px w-[18px] shrink-0 rounded-full bg-violet-400 @min-[260px]:mt-[7px] @min-[260px]:h-0.5 @min-[260px]:w-[22px]';
const HAIRLINE = 'mt-1 h-px shrink-0 bg-gray-200 @min-[260px]:mt-1.5';

const OPTION_ROW =
  'flex h-[15px] min-w-0 items-center gap-[5px] overflow-hidden rounded border border-gray-200 bg-white px-1.5 @min-[260px]:h-[18px] @min-[260px]:gap-1.5 @min-[260px]:rounded-[4px] @min-[260px]:px-2';
/** A letter in an outline, as a page of questions keys its options. */
const OPTION_KEY =
  'flex size-2.5 shrink-0 items-center justify-center border border-gray-300 bg-white text-[6px] font-semibold text-gray-500 @min-[260px]:size-[11px] @min-[260px]:text-[6.5px]';
const OPTION_LABEL =
  'min-w-0 flex-1 truncate text-[9px] leading-none text-gray-600 @min-[260px]:text-[10px]';

/**
 * The options a thumbnail lists one to a row where their labels are long: as
 * many as a tile has the height for.
 */
const LISTED_OPTIONS = 3;

/**
 * How wide a label may be and still share a row with another: ten half-ems,
 * about five Chinese characters or ten Latin ones. Any wider, and every
 * option takes a whole row — the quiz page lists them so — rather than each
 * showing half of itself.
 */
const HALF_ROW = 10;

/** Chinese characters, and the punctuation of their kind, are twice a Latin character's width. */
const WIDE_CHARACTER =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF]/u;

/** A label's width in half-ems. */
function labelWidth(label: string): number {
  // Math counts by what it typesets to: a command, a brace or a delimiter sets no glyph of its own.
  let width = 0;
  for (const character of label.replace(/\\[a-zA-Z]+|\\[()[\]]|[{}$]/g, '')) {
    width += WIDE_CHARACTER.test(character) ? 2 : 1;
  }
  return width;
}

/**
 * A quiz scene's thumbnail: a picture of the quiz page at its first question,
 * drawn as a page of the course library's covers — white, the question as a
 * serif heading, and under a rule the options to pick from. Never the page
 * itself: text to read — its math typeset, as the quiz page typesets it — and
 * nothing to answer with.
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
  const listed = options.some(
    (option: unknown, index: number) => labelWidth(optionParts(option, index).label) > HALF_ROW,
  );
  const rows = (listed ? options.slice(0, LISTED_OPTIONS) : options).map(
    (option: unknown, index: number) => {
      const { key, label } = optionParts(option, index);
      return (
        <div
          key={index}
          className={cn(
            OPTION_ROW,
            // A tile has the height for the third listed option only where it is wide.
            listed && index === LISTED_OPTIONS - 1 && 'hidden @min-[260px]:flex',
          )}
        >
          <span
            className={cn(
              OPTION_KEY,
              // Radio for one answer, checkbox for several: the shape the page asks with.
              question.type === 'multiple' ? 'rounded-[3px]' : 'rounded-full',
            )}
          >
            {key}
          </span>
          <span className={OPTION_LABEL}>
            <QuizText text={label} />
          </span>
        </div>
      );
    },
  );
  return (
    <div className="@container h-full w-full">
      <div className="h-full w-full @min-[120px]:hidden">
        <QuizMockup />
      </div>
      <div
        aria-hidden="true"
        className="relative hidden h-full w-full flex-col overflow-hidden bg-white px-3 pb-2 pt-2.5 @min-[120px]:flex @min-[260px]:px-4 @min-[260px]:pb-2.5 @min-[260px]:pt-3.5"
      >
        <p
          className={cn(
            HEADING_TYPE,
            'line-clamp-2 shrink-0 text-[10.5px] leading-[1.4] text-gray-800 @min-[260px]:text-[11.5px] @min-[260px]:leading-[1.5]',
          )}
        >
          <QuizText text={text} />
        </p>
        <span className={HEADING_RULE} />
        <div className={HAIRLINE} />
        {options.length > 0 ? (
          // The options need the tile's height under a two-line question; a narrower tile (a phone's
          // course row, a stacked folder tile's rear covers) shows the question alone.
          <div
            className={cn(
              'mt-1 min-h-0 gap-1 @min-[260px]:mt-[7px] @min-[260px]:gap-[5px]',
              listed ? 'hidden flex-col @min-[175px]:flex' : 'hidden grid-cols-2 @min-[175px]:grid',
            )}
          >
            {rows}
          </div>
        ) : (
          // A text question: the field its answer goes into.
          <div className="mt-1 hidden min-h-0 flex-1 rounded border border-dashed border-gray-300 @min-[175px]:block @min-[260px]:mt-[7px] @min-[260px]:rounded-[4px]" />
        )}
      </div>
    </div>
  );
}

/**
 * A quiz page before it has a question, or where its text would not be read:
 * the same page with the text left out — a heading bar, the two rules, and
 * three options in outline.
 */
function QuizMockup() {
  return (
    <div className="@container flex h-full w-full flex-col overflow-hidden bg-white px-1.5 py-1 @min-[120px]:px-3 @min-[120px]:pb-1.5 @min-[120px]:pt-2 @min-[260px]:px-4 @min-[260px]:pb-2.5 @min-[260px]:pt-3.5">
      <div className="h-1 w-3/5 shrink-0 rounded-full bg-gray-800 @min-[120px]:h-[7px] @min-[260px]:h-2" />
      <span className="mt-0.5 h-px w-3 shrink-0 rounded-full bg-violet-400 @min-[120px]:mt-1.5 @min-[120px]:h-0.5 @min-[260px]:mt-[7px] @min-[260px]:w-[22px]" />
      <div className="mt-0.5 h-px shrink-0 bg-gray-200 @min-[120px]:mt-1 @min-[260px]:mt-1.5" />
      <div className="mt-0.5 flex shrink-0 flex-col gap-0.5 @min-[120px]:mt-1 @min-[120px]:gap-1 @min-[260px]:mt-[7px] @min-[260px]:gap-[5px]">
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className={cn(
              'flex h-[6px] shrink-0 items-center gap-[3px] overflow-hidden rounded-[2px] border border-gray-200 px-[3px] @min-[120px]:h-3.5 @min-[120px]:gap-[5px] @min-[120px]:rounded @min-[120px]:px-1.5 @min-[260px]:h-[18px] @min-[260px]:gap-1.5 @min-[260px]:rounded-[4px] @min-[260px]:px-2',
              i === 2 && 'hidden @min-[260px]:flex',
            )}
          >
            <span className="size-1 shrink-0 rounded-full border border-gray-300 @min-[120px]:size-2.5 @min-[260px]:size-[11px]" />
            <span className="h-[2px] flex-1 rounded-full bg-gray-200 @min-[120px]:h-[5px] @min-[260px]:h-1" />
          </div>
        ))}
      </div>
    </div>
  );
}

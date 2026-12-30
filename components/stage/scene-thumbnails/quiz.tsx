'use client';

import { Component, lazy, Suspense, type ReactNode } from 'react';
import { ListChecks } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { QuizQuestion } from '@/lib/types/stage';
import type { SceneThumbnailSlotProps } from './types';
import { SceneTypeTag, TYPE_GRADIENT, TYPE_ICON, useSceneTypeLabel } from './type-tag';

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

/**
 * The paper a quiz's cover is drawn on: a pale violet, deepest where the
 * question starts, with a glow in the far corner — the quiz page's own panels
 * and buttons are violet. A slide's cover is white or the slide's own colour,
 * so the paper tells the two apart before a word of it is read. Light in
 * either theme, as the covers the library renders are.
 */
const QUIZ_PAPER =
  'bg-[radial-gradient(circle_at_100%_0%,rgba(167,139,250,.34),rgba(167,139,250,0)_56%),linear-gradient(135deg,#ece9fd_0%,#f6f4ff_48%,#ffffff_100%)]';

/** The quiz page sets each question on a card with a violet edge; the cover's paper carries the same edge. */
const PAGE_EDGE = 'absolute inset-y-0 left-0 w-[3px] bg-[linear-gradient(180deg,#a78bfa,#7c3aed)]';

/**
 * The heading's rule, here on the tag's own row: under the heading it would
 * cost a row of options the height of it.
 */
const HEADING_RULE =
  'h-[1.5px] flex-1 rounded-full bg-[linear-gradient(90deg,#a78bfa,rgba(167,139,250,0))] @min-[215px]:h-0.5';

/**
 * An option as the quiz page sets one: a white card with a key in its
 * selection colour. The key is filled, where the page's is grey until it is
 * picked: at a tile's size an outline sets no glyph apart from a slide's
 * bullets.
 */
const OPTION_ROW =
  'flex h-[17px] min-w-0 flex-none items-center gap-[5px] overflow-hidden rounded-[5px] border border-violet-200/60 bg-white px-[7px] shadow-[0_1px_2px_rgba(91,33,182,.08)] @min-[215px]:h-5 @min-[215px]:gap-[7px] @min-[215px]:rounded-md @min-[215px]:px-[9px] @min-[260px]:gap-2 @min-[260px]:px-2.5';

/**
 * A key's letter sits in the middle of its circle only where the browser draws
 * the two on one grid, and only in some pairs of letter and circle size. It
 * places type this small on whole pixels, and in the other pairs the letter
 * lands half a pixel high or low (13 with 8, for one). And it rounds a box to
 * whole pixels but not the type in it, so a key that landed between pixels drew
 * its circle half a pixel off its letter; `contain: paint` has the two rounded
 * together.
 *
 * From 215px the letter is also set a quarter of a pixel right of centre (half
 * a pixel of padding moves a centred letter half as far): drawn dead centre at
 * 8px, a B keeps the round of its lower outer corner and loses the upper one,
 * which reads as a tilt. The sizes and the offset are read off the app's own
 * surfaces.
 */
const OPTION_KEY =
  'flex size-[11px] shrink-0 items-center justify-center contain-paint text-[7px] font-bold leading-none text-white shadow-[0_1px_2px_rgba(124,58,237,.35)] @min-[215px]:size-3 @min-[215px]:[padding-left:0.5px] @min-[215px]:text-[8px] @min-[260px]:size-3.5';
const OPTION_LABEL =
  'min-w-0 flex-1 truncate text-[8.5px] leading-none text-gray-700 @min-[215px]:text-[9px] @min-[260px]:text-[9.5px]';

/** The field a written answer goes into: a caret waits in it, as on the page. */
const ANSWER_FIELD =
  'relative mt-[3px] hidden min-h-0 flex-1 rounded-md border border-dashed border-violet-300 bg-white/55 @min-[175px]:block @min-[215px]:mt-1 @min-[215px]:rounded-[7px] @min-[260px]:mt-[5px]';
const ANSWER_CARET =
  'absolute left-[7px] top-1/2 h-3 w-[2px] -translate-y-1/2 rounded-full bg-[linear-gradient(180deg,#a78bfa,#7c3aed)] @min-[215px]:left-[9px] @min-[215px]:h-3.5 @min-[260px]:left-2.5';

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

/** The mark of a page of questions, for its tag. */
function TypeIcon() {
  return <ListChecks className={TYPE_ICON} strokeWidth={2.4} />;
}

/**
 * A quiz scene's thumbnail: a picture of the quiz page at its first question,
 * drawn as a page of the course library's covers — a serif question on violet
 * paper, the page's type on a tag, and the options to pick from. Never the
 * page itself: text to read — its math typeset, as the quiz page typesets it —
 * and nothing to answer with.
 *
 * Until the scene has a question to show, and whenever the tile is
 * {@link SceneThumbnailSlotProps.compact}, the generic mockup stands in. So it
 * does in a tile too narrow to read a question in (a phone's course row): the
 * tile's own width decides, whichever surface draws it.
 */
export function QuizSceneThumbnail({ scene, compact }: SceneThumbnailSlotProps<'quiz'>) {
  const typeLabel = useSceneTypeLabel('generation.sceneTypeQuiz');
  const question = firstAskedQuestion(scene.content?.questions);
  if (compact) return <QuizMockup />;
  if (!question) return <QuizMockup label={typeLabel} />;
  // The page asks with the question's type, not with the options it carries: a
  // question answered in writing is a field to write in, whatever its options.
  const written = question.type === 'short_answer';
  const options = written
    ? []
    : (Array.isArray(question.options) ? question.options : []).slice(0, MAX_OPTIONS);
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
              TYPE_GRADIENT,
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
        <QuizMockup label={typeLabel} />
      </div>
      <div
        aria-hidden="true"
        className={cn(
          QUIZ_PAPER,
          'relative hidden h-full w-full flex-col overflow-hidden px-3 pb-1.5 pt-2 @min-[120px]:flex @min-[215px]:pb-2 @min-[215px]:pt-2.5 @min-[260px]:px-4 @min-[260px]:pb-2.5 @min-[260px]:pt-3.5',
        )}
      >
        <span className={PAGE_EDGE} />
        <div className="flex flex-none items-center gap-1.5 self-stretch @min-[260px]:gap-2">
          <SceneTypeTag icon={<TypeIcon />} label={typeLabel} />
          <span className={HEADING_RULE} />
        </div>
        <p
          className={cn(
            HEADING_TYPE,
            'mt-[3px] line-clamp-2 shrink-0 text-[10.5px] leading-[1.4] text-gray-900 @min-[215px]:text-[11px] @min-[215px]:leading-[1.45] @min-[260px]:text-xs',
          )}
        >
          <QuizText text={text} />
        </p>
        {options.length > 0 ? (
          // The options need the tile's height under a two-line question; a narrower tile (a phone's
          // course row, a stacked folder tile's rear covers) shows the question alone.
          <div
            className={cn(
              'mt-[3px] min-h-0 gap-1 @min-[215px]:mt-1 @min-[260px]:mt-[5px]',
              listed ? 'hidden flex-col @min-[175px]:flex' : 'hidden grid-cols-2 @min-[175px]:grid',
            )}
          >
            {rows}
          </div>
        ) : (
          <div className={ANSWER_FIELD}>
            <span className={ANSWER_CARET} />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * A quiz page before it has a question, or where its text would not be read:
 * the same page with the text left out — the tag, a heading bar and the
 * options in outline, each keyed by a filled mark.
 */
function QuizMockup({ label = '' }: { readonly label?: string }) {
  return (
    <div
      className={cn(
        QUIZ_PAPER,
        '@container relative flex h-full w-full flex-col overflow-hidden px-1.5 pb-1 pt-1.5 @min-[120px]:px-3 @min-[120px]:pb-1.5 @min-[120px]:pt-2 @min-[215px]:pb-2 @min-[215px]:pt-2.5 @min-[260px]:px-4 @min-[260px]:pb-2.5 @min-[260px]:pt-3.5',
      )}
    >
      <span className={PAGE_EDGE} />
      <div className="flex flex-none items-center gap-1 @min-[215px]:gap-1.5 @min-[260px]:gap-2">
        <SceneTypeTag icon={<TypeIcon />} label={label} labelFrom120px />
        <span className={HEADING_RULE} />
      </div>
      <div className="mt-0.5 h-1 w-3/5 shrink-0 rounded-full bg-gray-800 @min-[120px]:mt-1 @min-[120px]:h-[7px] @min-[215px]:mt-[3px] @min-[260px]:h-2" />
      {/* Two options where the tile has the height for them, three on a wide one: the sizes are what fits under the tag. */}
      <div className="mt-0.5 flex shrink-0 flex-col gap-0.5 @min-[120px]:mt-1 @min-[120px]:gap-1 @min-[215px]:mt-1 @min-[260px]:mt-[5px]">
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className={cn(
              'flex h-1.5 shrink-0 items-center gap-[2px] overflow-hidden rounded-[2px] border border-violet-200/60 bg-white px-[2px] @min-[120px]:h-2.5 @min-[120px]:gap-[3px] @min-[120px]:rounded-[4px] @min-[120px]:px-[5px] @min-[150px]:h-3.5 @min-[150px]:gap-[5px] @min-[150px]:rounded-[5px] @min-[150px]:px-[7px] @min-[215px]:h-5 @min-[215px]:gap-[7px] @min-[215px]:rounded-md @min-[215px]:px-[9px] @min-[260px]:gap-2 @min-[260px]:px-2.5',
              i === 1 && 'hidden @min-[120px]:flex',
              i === 2 && 'hidden @min-[260px]:flex',
            )}
          >
            <span
              className={cn(
                TYPE_GRADIENT,
                'size-1 shrink-0 rounded-full @min-[120px]:size-2 @min-[150px]:size-[11px] @min-[215px]:size-3 @min-[260px]:size-[13px]',
              )}
            />
            <span className="h-[2px] flex-1 rounded-full bg-gray-200 @min-[150px]:h-[5px] @min-[260px]:h-1" />
          </div>
        ))}
      </div>
    </div>
  );
}

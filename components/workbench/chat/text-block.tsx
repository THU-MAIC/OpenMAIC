'use client';

/**
 * Assistant Markdown renderer for the workbench chat.
 *
 * Streamdown owns the parse and render; four things are added:
 *
 *  - KaTeX math through Streamdown's stable math plugin configuration, with a
 *    same-parser guard that keeps ordinary currency and shell dollars literal.
 *  - `remark-cjk-friendly` BEFORE `remark-gfm`, because CommonMark's emphasis
 *    flanking rules misfire next to fullwidth CJK punctuation — e.g. `**smart**`
 *    quotes otherwise reach the user with their asterisks on (the spike's S10
 *    lesson). Streamdown's `remarkPlugins` prop REPLACES its defaults, so the
 *    defaults (`gfm`, `codeMeta`) are re-spread explicitly after the CJK plugin.
 *  - the `.wb-prose` skin (see `workbench-chat.css`), which styles Streamdown's
 *    `data-streamdown` node contract rather than its Tailwind class names.
 *  - an anchor override, so a link the agent writes to a course becomes the
 *    INLINE form of `CourseLink` — a link in the sentence — and the course's
 *    card stands right under the block (paragraph, list, quote) that first
 *    named it: one card per course per answer, none for a course the answer's
 *    tail already cards (`segmentCourseMentions`). Only hrefs that name a
 *    course are upgraded (`/classroom/<id>`, `?course=<id>`); every other link
 *    renders exactly as it did before, and outside `/workspace` — where there
 *    is no right pane — the link falls back to the plain anchor and no card
 *    is drawn.
 */
import { Fragment, useMemo } from 'react';
import type { fromMarkdown } from 'mdast-util-from-markdown';
import { fileReferenceHref, parseFileReference } from '@/lib/pbl/v3/file-reference';
import { remarkTeachingParagraphs } from '@/lib/pbl/v3/teaching-paragraphs';
import { Streamdown, defaultRemarkPlugins, parseMarkdownIntoBlocks } from 'streamdown';
import remend from 'remend';
import remarkCjkFriendly from 'remark-cjk-friendly';
import { createSafeMathPlugin } from '@/lib/markdown/safe-math-plugin';
import { courseIdFromHref, segmentCourseMentions } from '@/lib/workbench/course-link';
import { useWorkbenchCourseNavigation } from '@/lib/workbench/panel-context';
import { remarkSelectiveSingleDollarMath } from '@/lib/workbench/markdown-math';
import { wbStyles as styles } from './chat-styles';
import { LessonDiagram } from './lesson-diagram';
import { CourseLink } from './course-link';

const REMARK_PLUGINS = [
  remarkCjkFriendly,
  remarkSelectiveSingleDollarMath,
  ...Object.values(defaultRemarkPlugins),
];

const STREAMDOWN_PLUGINS = {
  // The official tokenizer handles `$$`; the Workbench extension validates
  // single-dollar candidates before accepting them as math. KaTeX runs with
  // the hardened options (formula-defined macros disabled).
  math: createSafeMathPlugin({ singleDollarTextMath: false }),
} as const;

const LESSON_PLUGINS = {
  ...STREAMDOWN_PLUGINS,
  renderers: [{ language: 'mermaid', component: LessonDiagram }],
};
const LESSON_ALLOWED_TAGS = { u: [] };

// remark-math already accepts an unterminated flow fence through EOF. Generic
// dollar completion can instead turn a delimiter inside fenced code into math.
// HTML completion would discard everything from the first < in f<u<2f onward.
const REMEND = { katex: false, htmlTags: false } as const;

// Table chrome (fullscreen/download) is workbench-irrelevant; the code block's
// copy action stays.
const CONTROLS = { table: false } as const;

const COMPONENTS = {
  a: ({
    href,
    children,
    ...rest
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { readonly node?: unknown }) => {
    const courseId = courseIdFromHref(href);
    // `node` is Streamdown's mdast handle; it is not a DOM attribute.
    const { node: _node, ...anchor } = rest;
    if (!courseId)
      return (
        <a href={href} {...anchor}>
          {children}
        </a>
      );
    return (
      <CourseLink
        courseId={courseId}
        variant="inline"
        label={children}
        fallback={
          <a href={href} {...anchor}>
            {children}
          </a>
        }
      />
    );
  },
} as const;

const LESSON_COMPONENTS = {
  ...COMPONENTS,
  // Only the underline and its contents belong in the lesson, even when
  // the sanitizer permits a global attribute such as title.
  u: ({ children }: React.HTMLAttributes<HTMLElement>) => <u>{children}</u>,
  p: ({
    children,
    node,
    ...props
  }: React.HTMLAttributes<HTMLParagraphElement> & {
    node?: { children?: { type?: string; tagName?: string }[] };
  }) => (
    <p
      {...props}
      data-pbl-lead={
        node?.children?.length === 1 &&
        node.children[0]?.type === 'element' &&
        node.children[0]?.tagName === 'strong'
          ? 'true'
          : undefined
      }
    >
      {children}
    </p>
  ),
};

// Normalize lesson references before Streamdown checks URLs. The host file list is
// authoritative for both current messages and history. Code examples are not links.
function lessonFileLinks(files: readonly string[]) {
  type Tree = ReturnType<typeof fromMarkdown>;
  function visit(node: Tree | Tree['children'][number]) {
    if (node.type === 'link' || node.type === 'definition') {
      const ref = parseFileReference(node.url);
      if (ref && files.includes(ref.path))
        node.url = fileReferenceHref(ref.path, ref.line, ref.end);
      else if (files.includes(node.url)) node.url = fileReferenceHref(node.url);
    } else if ('children' in node) node.children.forEach(visit);
  }
  return () => visit;
}

const NO_EXCLUSIONS: ReadonlySet<string> = new Set();
const diagramFence = /^\s*(?:`{3,}|~{3,})[ \t]*mermaid\b/m;

export function TextBlock({
  text,
  streaming = false,
  excludeCourseCards = NO_EXCLUSIONS,
  variant = 'default',
  lessonFiles,
  teachingParagraphs = false,
  paced = false,
}: {
  text: string;
  streaming?: boolean;
  variant?: 'default' | 'lesson';
  lessonFiles?: readonly string[];
  teachingParagraphs?: boolean;
  /** Commit each supplied lesson text update in the same render. */
  paced?: boolean;
  /**
   * Courses that get no card under this text: carded earlier in the same
   * answer, or among the cards at its tail (`chat-timeline`).
   */
  excludeCourseCards?: ReadonlySet<string>;
}) {
  const navigation = useWorkbenchCourseNavigation();
  const plugins = useMemo(() => {
    if (variant !== 'lesson') return REMARK_PLUGINS;
    return [
      ...REMARK_PLUGINS,
      ...(lessonFiles ? [lessonFileLinks(lessonFiles)] : []),
      ...(teachingParagraphs ? [remarkTeachingParagraphs] : []),
    ];
  }, [variant, lessonFiles, teachingParagraphs]);
  const segments = useMemo(() => {
    if (navigation) return segmentCourseMentions(parseMarkdownIntoBlocks(text), excludeCourseCards);
    // The diagram renderer tracks its open fence and waits for the closing one.
    // Keep that block on its own so the adjacent paced prose can commit immediately.
    const blocks = paced && diagramFence.test(text) ? parseMarkdownIntoBlocks(text) : [text];
    return blocks.map((markdown) => ({ markdown, cards: [] as readonly string[] }));
  }, [navigation, text, excludeCourseCards, paced]);
  if (!text) return null;
  return (
    <div className="wb-prose">
      {segments.map((segment, index) => {
        const synchronous = paced && !diagramFence.test(segment.markdown);
        return (
          <Fragment key={index}>
            {/* No typewriter caret, no block animation: streaming text just
              streams, quietly. (Walkthrough verdict: the caret read as too
              heavy.) */}
            {segment.markdown ? (
              <Streamdown
                mode={synchronous ? 'static' : 'streaming'}
                remarkPlugins={plugins}
                plugins={variant === 'lesson' ? LESSON_PLUGINS : STREAMDOWN_PLUGINS}
                isAnimating={variant === 'lesson' && streaming && index === segments.length - 1}
                remend={REMEND}
                controls={CONTROLS}
                components={variant === 'lesson' ? LESSON_COMPONENTS : COMPONENTS}
                allowedTags={variant === 'lesson' ? LESSON_ALLOWED_TAGS : undefined}
                parseIncompleteMarkdown={streaming && index === segments.length - 1}
              >
                {synchronous && streaming && index === segments.length - 1
                  ? remend(segment.markdown, REMEND)
                  : segment.markdown}
              </Streamdown>
            ) : null}
            {segment.cards.length > 0 ? (
              <div
                className={styles.courseLink.mentionSet}
                data-testid="workbench-course-mention-cards"
              >
                {segment.cards.map((courseId) => (
                  <CourseLink key={courseId} courseId={courseId} variant="block" />
                ))}
              </div>
            ) : null}
          </Fragment>
        );
      })}
    </div>
  );
}

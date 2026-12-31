import type { CourseTaskReference } from '@/lib/server/sessions/course-task-types';

/**
 * How a page gets written in this runtime.
 *
 * Built-in skills describe what a page teaches, how it sounds and how it looks,
 * and never name the tools that write it. Everything tied to those tools (which
 * input carries what, how a failed call is retried) lives here, so a change to
 * the way pages are written changes this text and not the skills.
 */
export const PAGE_AUTHORING_GUIDE = [
  '## Writing pages',
  '',
  'Skills say what a page must teach, how it sounds and how it looks. This section says how to write it, and applies wherever a skill tells you to build a page, write its narration or rebuild it.',
  '',
  "- Build a page: one `generate_scene` call per page, in ascending order, with the page's settled title, type and brief. Each successful call is a durable checkpoint: the page survives an interruption only once the call has returned. A `pbl` page is built the same way and lands as a full project.",
  '- The generator sees only what you pass in that call, not this conversation, the plan, the other pages or any skill. Naming a skill or a profile in an input does nothing. Write out what the page needs.',
  '- `brief` and `materialFacts` carry what the page says: the teaching intent, what the learner does, and the sourced facts the page must present, quoted concretely with their attribution. Their wording can become text on the page, so keep planning labels, time budgets and narration rules out of them.',
  "- For a slide or interactive page, and only for those page types, also pass `design`: a call for any other page type that carries it is refused. It holds how the page looks: the course style restated in full, and for a slide, then this page's own layout, meaning what the learner must see at a glance, the regions with rough proportions, and which content sits where in what form (table, steps, cards, diagram, chart, formula). Refer to content by role instead of repeating it.",
  '- For an interactive page, pass the widget the plan settled on as `widgetType`, with a matching `widgetOutline` that is never empty.',
  '- `media` carries existing images: one `{ src, description, width, height }` each, with the src returned by the tool that produced it. A page generated without `media` has no figure, and patching one in later loses the layout that would have been built around it.',
  '- Narration is written by a separate call that sees the brief, the finished page and the roster. Carry a narration style in the roster personas, and check the first page against it. Where the saved narration misses the style, correct the lines with `patch_stage`, or rewrite them with `generate_actions` and a `styleDirective`.',
  '- Write narration for a page that already exists, such as a copied or imported one: call `generate_actions` on it, one page at a time in order. It drafts the full set of playback actions from the page and the course context. Never call `generate_scene` for this: it replaces the page.',
  '- Insert a page before existing ones: `edit_deck` `insert` creates an empty page at that position, then `generate_scene` fills it with its own type and brief. A page added at the end needs no empty page first.',
  '- Rebuild a page from scratch: `generate_scene` at its order with an `instruction`. This discards the page, so use it only when the user plainly wants the page rebuilt.',
  '- When `generate_scene` or `patch_stage` reports interactive page runtime errors, fix them with `patch_stage` before moving on.',
  '',
  'When `generate_scene` fails, count attempts by `stageId + order`. Changing the title or brief, or generating another page in between, does not reset the attempt.',
  '',
  '- For `prompt-unavailable` or another deterministic failure, do not repeat the same call.',
  '- For `invalid-model-output`, change the brief without changing the settled teaching intent, then retry once. Retry once for a clearly transient provider failure too.',
  '- If that retry fails, do not call `generate_scene` again for that page during this run. Leave it unwritten and go on to the later pages.',
].join('\n');

const insert = [
  '- Build a page: one `edit_deck` call with `op: "insert"`, `stageId`, `type`, `title`, `atOrder`, the complete `content` and the sibling `actions` together. One page per call, in ascending order. Write `op`, `stageId`, `type`, `title` and `atOrder` first, before `content` and `actions`. Never insert a blank page to fill later. Each successful call is a durable checkpoint: the page survives an interruption only once the call has returned.',
  '- Insert a page before existing ones the same way: `atOrder` is the position it takes, and later pages move back.',
];

const speech = [
  "- Write the teacher's full words in speech actions, in the teacher's persona, without speaker labels, stage directions or simulated replies. Teach the reasoning and takeaways beyond the visible text. Open the lesson once, bridge naturally between pages and close with a synthesis.",
  '- Before writing a page, check each line against the visible targets, values and units at that point in playback.',
];

const layout = (image: boolean) => [
  '- Compose `content.canvas` in the settled course style. Keep text concise and editable, separate from illustrations, and layer text over shapes for panels and callouts.' +
    (image
      ? ' Place existing images directly as image elements, with the src returned by the tool that produced them.'
      : ' Use text and shapes for illustrations. Do not insert image elements.'),
  '- Give each element the narration points at an explicit unique `id`, and in the same insert use that `elementId` for a `spotlight` or `laser` immediately before the speech explaining it. Plan several focus-and-explain beats per content slide.',
  '- When adding an element later with `patch_stage` `add_element`, omit `id` and use the one the tool returns.',
  '',
];

const quiz = [
  '- Write `content.questions` in full: the requested number and types of questions, each testing what earlier pages taught. Every choice question carries its `answer` array, and each entry is the `value` of one of its options. Wrong options are plausible mistakes, and `analysis` says why the answer holds.',
  '',
];

export const WIDGET_ACTION_GUIDE = [
  '- Guide the activity with speech paired with widget actions. In the HTML, use `window.addEventListener("message", ...)` to handle them: widget_highlight sends HIGHLIGHT_ELEMENT, widget_annotation sends ANNOTATE_ELEMENT and widget_reveal sends REVEAL_ELEMENT, each with { type, target, content }; widget_setState sends SET_WIDGET_STATE with { type, state, content }. Check targets, guard unexpected payloads and avoid undeclared globals.',
  '- For each adjustment the teacher demonstrates, put a `widget_setState` with the full intended control values before the speech describing the result. A highlight only points. When the learner explores, ask what they see without assuming a result.',
  '- Derive readouts and graphics from the same calculation for manual and scripted inputs, and convert units to pixels only for drawing. Trace the initial state, the control limits and the demonstrated steps: direction and scale must agree with the values and stay in view.',
];

export interface AuthoringCapabilities {
  workspace: boolean;
  references?: readonly CourseTaskReference[];
  interactive: 'off' | 'isolated' | 'standard';
  image: boolean;
  tts: boolean;
}

export const workbenchAuthoring: AuthoringCapabilities = {
  workspace: true,
  interactive: 'standard',
  image: true,
  tts: true,
};

/**
 * The same contract when the agent writes pages itself: no page generator is
 * registered, and every page type lands through one `edit_deck` insert.
 */
export function directPageAuthoringGuide({
  workspace,
  references,
  interactive,
  image,
  tts,
}: AuthoringCapabilities = workbenchAuthoring) {
  return [
    '## Writing pages',
    '',
    'Skills say what a page must teach, how it sounds and how it looks. This section says how to write it, and applies wherever a skill tells you to build a page, write its narration or rebuild it. You write every page yourself. There is no page generator in this session: where an installed skill or an earlier message says `generate_scene`, write the page with one `edit_deck` insert, and where it says `generate_actions`, write the `/actions` of that page yourself. Anything such a step says to pass to a generator is an instruction to you about that page.',
    '',
    ...insert,
    '- A rejected insert wrote nothing: correct what the error names and insert again. A successful insert is saved even when it reports problems: repair that page with `patch_stage`, never insert it again. After an interrupted or unclear insert, call `list_scenes` before writing, because the page may already be there.',
    ...(interactive !== 'off'
      ? [
          '- For new interactive HTML, the platform supplies publishState for direct calls from inline scripts. Do not define or guard it. Wrap the activity in #experiment and call publishState({summary, state}) on initial render and changes with learner-visible information only. Preserve existing custom publishers.' +
            (interactive === 'standard' ? ' Repair runtime feedback with patch_stage.' : ''),
        ]
      : []),
    ...(!references
      ? [
          '- Before the first page read `stage-dsl` and its `references/actions.md`, then the reference for each type before its first page: `slide-dsl` and `slide-craft` for slides, `references/widget.md` for interactive pages, `references/quiz.md` for quizzes, `references/pbl.md` for projects. Read each once.',
        ]
      : references.length
        ? [
            '- Before writing, read the listed stage DSL and action references. Before the first page of each type read its listed references, including slide layout and canvas guides for slides. Read each once, and specialized chapters only as needed.',
          ]
        : []),
    '- Write out the page, not a description of it. Planning labels, time budgets and narration rules stay out of what the learner sees.',
    '',
    'Narration:',
    '',
    ...speech,
    ...(workspace
      ? [
          '- Reserve `discussion` for genuine reflection, as the last action. Use `play_video` for an embedded video before moving on.',
          '- A copied or imported page: write its `/actions` with `patch_stage`, one page at a time in order. Never insert the page again for this.',
        ]
      : []),
    ...(tts
      ? [
          '- When `generate_tts` is available, call it for new or changed speech and retry only missing audio.',
        ]
      : ['- Keep narration as speech text without audio.']),
    '',
    'Slides:',
    '',
    ...layout(image),
    ...(interactive !== 'off'
      ? [
          'Interactive pages:',
          '',
          '- Put complete standalone HTML in `content.html`, ' +
            (interactive === 'isolated'
              ? 'as the only content field. Omit url, widgetConfig and widgetType. Use inline CSS and JavaScript. No external resources, media, network, links, forms, frames, TeX, modules or imports. In HTML text escape literal <, > and & as &lt;, &gt; and &amp;, leaving tags and scripts intact.'
              : 'with `widgetType` and `widgetConfig.type` consistent.') +
            ' The page runs in a sandboxed srcDoc iframe whose size varies: fill its full width and height instead of fixing a pixel size, in the course style, and make everything fit at 1280x720 without clipping or scrolling. Prefer self-contained HTML, CSS, SVG, Canvas and JavaScript. Never load third-party CDN scripts or remote fonts.',
          ...WIDGET_ACTION_GUIDE,
          ...(interactive === 'standard'
            ? [
                '- When a write reports runtime errors, the page is already saved: fix it with targeted `patch_stage` edits, preferably `str_replace` on `/content/html`, at most two rounds per page. If it is still broken, keep the page, go on and name the gap.',
              ]
            : [
                '- Runtime errors reject the draft before saving. Resubmit a rejected insert with edit_deck. Use patch_stage only for a saved page.',
              ]),
          '',
        ]
      : []),
    'Quizzes:',
    '',
    ...quiz,
    ...(workspace
      ? [
          'Projects (`pbl`):',
          '',
          '- Write a complete `content.projectV2` as "Creating a project page" in `references/pbl.md` describes: one outcome, an instructor, and milestones whose tasks each end in something that can be judged.',
          '',
          'Rebuild a page from scratch: write the replacement with one `edit_deck` insert at its order, then delete the old page, which has moved one position back. Do it in that order so a failed insert loses nothing, and only when the user plainly wants the page rebuilt. For anything smaller, patch the page.',
        ]
      : []),
  ].join('\n');
}

export const DIRECT_PAGE_AUTHORING_GUIDE = directPageAuthoringGuide();

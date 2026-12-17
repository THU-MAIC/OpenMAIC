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
  "- For a slide, and only for a slide, also pass `design`: a call for any other page type that carries it is refused. It holds how the page looks: the course style restated in full, then this page's own layout, meaning what the learner must see at a glance, the regions with rough proportions, and which content sits where in what form (table, steps, cards, diagram, chart, formula). Refer to content by role instead of repeating it.",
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

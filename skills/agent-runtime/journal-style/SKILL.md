---
name: journal-style
title: "Journal Style"
description: Apply a hand-crafted journal style to editable slides and interactive pages. Use for notebook or grid-paper themes with sticky notes, taped photos, and pixel lettering. Keep the lesson plan and narration intact. For matching an imported deck, use style-clone.
---

# Journal Style

[Creator credit for this skill](https://github.com/THU-MAIC/OpenMAIC/issues/2612#issuecomment-7911158331)

A page in this style looks like a page of a well-kept notebook: grid paper, a
few thick-outlined cards that cast a hard ink shadow, one sticky note, photos
taped in as polaroids, a stamp that says Yes or No. It is friendly without
being childish, and every page has one thing that is obviously the point.

Use the course language for visible copy, including labels in the examples.
Keep the lesson plan and narration targets intact. Follow the active page
authoring instructions. Use the exact element values in the slide kit when
composing a page directly. Verify each saved page and patch only missing
or incorrect styles. Apply the same checks when editing an existing page.

Files:

| File | Read when |
|---|---|
| `journal-style/references/slide-kit.md` | before dressing the first slide — themes, the background for each theme, every component as exact `add_element` JSON, layout maps, text sizes |
| `journal-style/references/genui-page.html` | before writing the first interactive page — the full page template with the three themes, the components as CSS classes and the pixel mark |

## Step 0 — settle the theme with the plan

In the course plan (stage-design step 1) name one theme for the whole course and
keep it: **cream** (warm, default), **blush** (soft, for lighter
topics), **sky** (cool, for science and tech). One accent colour per
course; never mix themes between pages.

Plan the visual treatment of each slide around this brief and the layout
maps in the kit:

> Journal Style: grid-paper background (it is set later — leave the top-right corner
> x>760, y<60 empty). Titles in ZCOOL KuaiLe, body in Noto Sans SC, ink
> #1D1D1F. Few, large cards with thick ink outlines; one accent colour <the
> theme's ACC>; every picture framed as a photo; at most one sticky note.
> Left margin 50, content between y 118 and 505.

## Step 1 — dress each slide right after it is generated

After saving each slide, read it with `read_stage` `detail:"source"`.
Before synthesizing narration, fix any mismatches in one `patch_stage` batch:

1. **Set the background** — `set /content/canvas/background` to the theme's
   value from kit §2. That value already contains the grid and the pixel
   **OpenMAIC** mark. Never add the mark as an element; keep anything from
   covering x 760–950, y 20–60.
2. **Restyle existing elements**, in place, so narration bindings stay valid:
   - Page title (the largest text near the top): content's `font-family` →
     `ZCOOL KuaiLe` (also `defaultFontName`), colour `#1D1D1F`, size 32 px;
     move it to `left 50, top 40, width 720`. Remove `<strong>` from it.
   - Other text: `defaultFontName` `Noto Sans SC`, colour `#1D1D1F` (captions
     `#655F66`); an accent word may be wrapped in `<span style="color:{ACC}">`.
   - Panel / card shapes: `fill` → `{CARD}` (or `{ACCL}` for the key idea,
     `#E4E6E9` for background info), `outline` →
     `{"color":"#1D1D1F","width":2.5,"style":"solid"}`, and — **only if the shape
     has no label text** — `shadow` → `{"h":3,"v":3,"blur":0,"color":"#1D1D1F"}`.
     Remove gradients (`remove …/gradient`) so the flat fill shows.
   - Labelled shapes (buttons, tags): make them pills — outline 2 px, no shadow,
     label bold 14–16 px.
   - Images: `outline` → `{"color":"#1D1D1F","width":1.5,"style":"solid"}`, then
     `add_element` a polaroid frame **before** the image (`index` = the image's
     index): a `{CARD}` roundRect 10 px larger on left/top/right and 44 px
     larger at the bottom, plus a ZCOOL caption under the picture and a tape
     strip on top (kit §4 Polaroid).
   - Lines and arrows: `color` → `{ACC}` (or `#1D1D1F`), width 3.
3. **Add the furniture** the page lacks (kit §3): the eyebrow line above the
   title and the footer, on every page but the cover; and at most one or two
   signature pieces that fit the content — a sticky note for the question, a
   stamp on the answer, a band for the conclusion, a Mac window for a chat.

Then read the page source once more and check: every text fits its box (height
= size × lineHeight × lines + 20), nothing crosses x 950 or y 512 (except the
footer), the top-right corner is clear, and no shadowed shape carries a label.

**If a new layout is essential**, keep existing element IDs where possible.
For elements that must be replaced, first record the original targets. Rebuild
from a layout map: `delete_element` only the superseded elements, `add_element` the
kit components with this page's words, then read the source and re-point every
`spotlight` / `laser` action's `elementId` to the new ids (`patch_stage set
/actions/N/elementId`). A narration that points at a deleted element is a
defect.

Element JSON in the kit uses `{TOKEN}` placeholders. Substitute the theme's
values before sending; a literal `{ACC}` in a colour field renders nothing.

## Step 2 — interactive pages

Start every interactive page from `references/genui-page.html`:

- Set `<html data-theme="cream|blush|sky">` to the course theme. Everything
  else (grid, colours, mark) follows from it.
- Keep the blocks marked “keep intact” as they are: the frame fills the whole iframe
  with grid paper (no black bars at any aspect ratio), the 1280 × 720 stage
  scales to fit, the pixel OpenMAIC mark is drawn by script.
- Build the page from the component classes: `.card` (`.a` key idea, `.g`
  background info, `.y`, `.ok`), `.sticky`, `.kicker`, `.pill`, `.stamp`,
  `.band`, `.quote`, `.paper`, `.dash`, `.pola` (+ `.tape`), `.mac` (+ `.bub.me`
  / `.bub.ai`), `.num`, `.btn`. Headlines use `class="hand"` or `.title`.
- Narration drives the page: each speech line is one step;
  `widget_setState {"step":k}` goes right before line k. Mark elements with
  `data-step="k"` (appears at step k and stays) or `data-only="k,m"`. Extra
  per-step animation goes in `onStep(i, animate)`. The page opens on its last
  step so the thumbnail shows the finished page.
- Interactive pieces (drag, sort, sliders, quizzes inside the page) use `.btn`
  and the card look; give feedback with a stamp, a green `.ok` card or a
  gentle shake — never an alert dialog.
- Hard limits: everything inside 1280 × 720 (content area x 64–1216, y 130–650),
  no network (no CDN, no web fonts, no remote images — draw with SVG/canvas or
  use `data:` images), keep the page under ~150 KB. ZCOOL KuaiLe is not
  available inside the interactive frame; the template falls back to a bold
  system sans on purpose — do not try to load a font.

## The house rules (they apply to every page)

1. **One idea per page, and it shows at a glance.** The title says what the
   learner sees or thinks, not the topic name. The single most important word
   gets the accent colour; nothing else does.
2. **No empty pages, no crowded ones.** Fill the content area down to about
   y 500. Two lonely text cards are not a page: add the picture, the stamp or
   the sticky note that carries the idea — or enlarge one step.
3. **Pictures are taped in, never loose.** Every image is a polaroid (frame +
   caption + tape), tilted −2°…2°.
4. **Conversations with AI, apps, files and settings live in a Mac window.**
5. **Show processes as one continuous flow** — numbered steps, a chain of
   pills with arrows, a timeline. Never 4- or 6-panel comic grids.
6. **Do not repeat a layout on consecutive pages.** Rotate through the maps.
7. **One of each signature piece per page at most**: one sticky note, one
   stamp, one band, one big number.
8. **Colour has meaning.** Accent = what to remember; grey = background,
   rules, things people wrote by hand; green = right; red = wrong or stop.
   Illustrative numbers say “illustration”.
9. **Facts are checked.** Dates, numbers, quotes and sources on a page must be
   true; put the source in small grey type on the page.
10. **No maps or national borders** drawn by hand.

## Before you call the course done

- Every slide has the theme background (so every page shows the OpenMAIC mark
  top-right and nothing covers it).
- Every title is ZCOOL KuaiLe 32 px at the same position; every content page
  has the eyebrow and footer.
- No text spills out of its box; no shadowed shape has a label; no `{TOKEN}`
  is left in any field.
- Every `spotlight` / `laser` points at an element that exists.
- Interactive pages use the same `data-theme` as the slides.

---
name: slide-dsl
title: "页面数据结构"
description: Field-level reference for the OpenMAIC slide canvas DSL — canvas geometry, background, theme, z-order, JSON Pointer patching with read_stage and patch_stage, closed structure-schema validation, core element fields (text, shape, image, line, latex), raw prose HTML/CSS rendering rules, and on-demand references for specialized elements (chart, table, code, video, audio) and PPTX export parity. Nothing filters markup or normalizes values; the structure schema is the only write gate. Load before patching unfamiliar slide fields, after a rejected patch, or when an accepted edit produces no visible change. This is a field reference and not a procedure — page-clone and pro-editing govern edit workflows, and slide-craft governs visual design.
---

# The slide DSL

A slide scene is persisted JSON checked **only** against the closed DSL
**structure** schema (`additionalProperties: false`, field types, closed unions,
tuple arity, and server-owned identity). There is no markup allow-list, no HTML
or CSS sanitizer, no color/font normalization, and no geometry clamping:
`patch_stage` persists your value byte for byte. The sole automatic server
rewrite is KaTeX `html` regeneration when a `latex` element's `latex` field
changes.

## On-demand references

This manual covers the canvas, pointer rules, prose HTML/CSS, and the five core
element types (`text`, `shape`, `image`, `line`, `latex`). Load the matching
reference with `read` (resolve under `slide-dsl/`, e.g.
`slide-dsl/references/specialized-elements.md`) before touching those surfaces:

| Task | Read first |
| --- | --- |
| Create or patch any `chart`, `table`, `code`, `video`, or `audio` element | [`references/specialized-elements.md`](references/specialized-elements.md) (`slide-dsl/references/specialized-elements.md`) — mandatory before writing these five types |
| Diagnose thumbnail vs. classroom differences or PPTX export HTML/CSS drops | [`references/export-and-parity.md`](references/export-and-parity.md) (`slide-dsl/references/export-and-parity.md`) |

## Reading before writing

| `read_stage` `detail` | Returns | Use |
| --- | --- | --- |
| `tree` (default) | Compact inventory (`id`, `type`, plain stripped text, box coordinates, `src`) | Locating elements. **Never** use as a patch source (all HTML/styles are stripped). |
| `source` | Exact whole-page JSON (`content` + `actions`; no per-element projection, so indices never drift) | Every patch. Read `detail:"source"` before and after writing. |
| `text` | `{ path, id, type, text }` per text element (`/content/canvas/elements/N`) + `combinedText` (`latex` → source, `code` → `\n`-joined lines, `table` → ` \| `-joined cells) | Proving old copy left zero residue. |

## Document and canvas

`scene.content` is `{ type: 'slide', schemaVersion?: number, canvas: Slide }`.
`type` and `schemaVersion` sit outside `/content/canvas/`; every slide-canvas
pointer begins `/content/canvas/`.

Shared sub-object shapes used across canvas and elements:
- `Outline`: `{ style?: 'solid' | 'dashed' | 'dotted', width?: number, color?: string }`
- `Shadow`: `{ h: number, v: number, blur: number, color: string }`
- `Gradient`: `{ type: 'linear' | 'radial', colors: { pos: number, color: string }[], rotate: number }` (`pos` is `0`–`100` without `%`; `rotate` is degrees, **ignored when `type` is `'radial'`**)

| Canvas field | Req | Contract and renderer behavior |
| --- | --- | --- |
| `id` | yes | Page identity (`string`). Changing `/content/canvas/id` is rejected. |
| `viewportSize` | yes | Design-space width in px: **`1000`**. |
| `viewportRatio` | yes | Height ÷ width: **`0.5625`** → **`1000 × 562.5`** px (16:9) canvas. |
| `theme` | yes | `{ backgroundColor, themeColors[], fontColor, fontName, outline?: Outline, shadow?: Shadow }` (first four required). **Only `fontColor` and `fontName` are painted** (inherited on the element wrapper). `backgroundColor` is **not** the page background; `themeColors`, `outline`, and `shadow` are editor defaults only. |
| `elements` | yes | Element array **in paint order** (`0` = bottom, last = top; CSS `z-index` equals array index; no `zIndex` field). |
| `background` | no | `{ type: 'solid' \| 'image' \| 'gradient', color?: string, image?: { src: string, size: 'cover' \| 'contain' \| 'repeat' }, gradient?: Gradient }` |
| `animations` | no | `{ id, elId, effect, type: 'in' \| 'out' \| 'attention', duration, trigger: 'click' \| 'meantime' \| 'auto' }[]`. **Nothing plays them in playback** (preserve existing entries; `delete_element` cleans up bound entries). |
| `turningMode` | no | `'no' \| 'fade' \| 'slideX' \| 'slideY' \| 'random' \| 'slideX3D' \| 'slideY3D' \| 'rotate' \| 'scaleY' \| 'scaleX' \| 'scale' \| 'scaleReverse'` |
| `sectionTag` | no | `{ id: string, title?: string }` |
| `type` | no | `'cover' \| 'contents' \| 'transition' \| 'content' \| 'end'` |
| `script` | no | `string` — speaker notes imported from `.pptx` |

All canvas fields except `id` (and element `id`/`type`) are patchable (e.g.
`/content/canvas/background/color`, `/content/canvas/theme/fontColor`).

- **Canvas geometry**: origin `(0, 0)` top-left, `0 ≤ left ≤ 1000`, `0 ≤ top ≤ 562.5`; center horizontally at `(1000 - width) / 2`, vertically at `(562.5 - height) / 2`. Scales uniformly to fit its container; live DOM does not clip at canvas edges, but snapshots/exports crop at `1000 × 562.5`.
- **`background` selector**: `background.type` selects which payload paints; inactive payload fields are inert. Missing `background` or missing active payload falls back to `#fff` (except `type: 'solid'` without `color` → transparent; `image.size: 'repeat'` sets `background-repeat: repeat` + `background-size: contain`).

## Patching with `patch_stage`

| Op | Fields | Behavior |
| --- | --- | --- |
| `set` | `path`, `value` | Replaces a leaf or adds an optional object key (`value` required). |
| `remove` | `path` | Deletes an optional object key or splices a bounded array index (`value` forbidden). |
| `str_replace` | `path`, `oldText`, `newText`, `replaceAll?` | Replaces one exact unique substring inside a string field (`replaceAll: true` for all matches). |
| `add_element` | `element` (**no `id`**), `afterId?` or `index?` | Inserts a complete element (all required fields for its `type`); server assigns `id`. Pass `afterId` **or** `index` (`0..elements.length`), never both; omit both to append on top. |
| `delete_element` | `elementId` | Removes the element and any bound `canvas.animations` entries. |

- **JSON Pointers**: begin `/content/canvas/`. Address the leaf, never the whole element object. Array indices are canonical 0-based integers (`0`, `1`, `2`; `03`, `-1`, `/-`, and out-of-bounds fail). Every intermediate segment must exist; paths cannot cross scalars. Escape `/` as `~1` and `~` as `~0` (bare `~` or `~2` fails).
- **Restacking z-order**: `set` `/content/canvas/elements` whole with the exact same `id` set and identical `id → type` pairings in the new order.

## What schema validation refuses

Batches are atomic: **a rejected write changes nothing** and names the offending path.

1. **Pointer refusals**: path outside `/content/canvas/`, malformed `~` escape, non-canonical or out-of-bounds index, missing intermediate container, crossing a scalar, `remove` on a missing target, `set` without `value`, or `remove` with `value`.
2. **Identity refusals**: changing `/content/canvas/id`; adding, removing, renaming, or duplicating element `id`s via `set`/`remove`; changing an existing element's `type` (use `delete_element` + `add_element`); `add_element` carrying `id` or both `afterId` and `index`.
3. **Closed-schema refusals (`additionalProperties: false` at all levels)**: unknown fields, wrong types, values outside closed unions, removing required fields, wrong tuple arity (`viewBox` `[w, h]`, `points` `[start, end]`, `clip.range` `[[x1,y1],[x2,y2]]`), or fields belonging to another element `type`.

**Unchecked by validation**: HTML tags, CSS declarations, color strings, text overflow, contrast, off-canvas coordinates, chart `series`/`labels` lengths, or manual `html` vs. `latex` mismatch.

## Common element fields and playback surfaces

Every element requires `id`, `type`, `left`, `top`, `width`, `height`, `rotate` — **except `line`, which has no `height` and no `rotate`** (patching either onto `line` fails `additionalProperties: false`).

- `left`, `top`, `width`, `height` are design px of the **unrotated** box; `rotate` is clockwise degrees around box center.
- Optional on all elements: `lock` (`boolean`), `groupId` (`string`), `name` (`string`), and `link` (`{ type, target }` — exported to PPTX, not clickable in playback). Preserve them when present.
- `@openmaic/renderer` paints thumbnails, classroom playback, whiteboard, and `@openmaic/editor`. Classroom playback anchors `text` at `top` (ignoring `vAlign`), enlarges small `latex` formulas to fill their frame, and clamps `image` within box `width` — see [`references/export-and-parity.md`](references/export-and-parity.md).

## Core element types (`text`, `shape`, `image`, `line`, `latex`)

> Read [`references/specialized-elements.md`](references/specialized-elements.md) before creating or patching `chart`, `table`, `code`, `video`, or `audio`.

### `text`

**Required**: `content` (HTML string), `defaultFontName`, `defaultColor`, plus common geometry. **Words**: `content`.

| Optional | Default | Type / renderer behavior |
| --- | --- | --- |
| `fill` | none | Box background color — painted **only** to declared `height` |
| `outline` | none | `Outline` stroke at declared box bounds |
| `lineHeight` | `1.5` | `number` multiplier |
| `wordSpace` | `0` | `number` (px) `letter-spacing` |
| `paragraphSpace` | none (`0`) | `number` (px) bottom margin on every `<p>` except the last |
| `opacity` | `1` | `number` `0`–`1` across box `fill` and glyphs |
| `shadow` | none | `Shadow` (`text-shadow`) |
| `vertical` | `false` | `boolean` (`writing-mode: vertical-rl`) |
| `vAlign` | `'top'` | `'top' \| 'middle' \| 'bottom'` — thumbnails only; **classroom playback always anchors at `top`** |
| `textType` | none | `'title' \| 'subtitle' \| 'content' \| 'item' \| 'itemTitle' \| 'notes' \| 'header' \| 'footer' \| 'partNumber' \| 'itemNumber'` (unread metadata) |

**Traps**: (1) Inline `color` / `font-family` in `content` overrides `defaultColor` / `defaultFontName`. (2) **10 px padding on all four sides** leaves **`(width - 20) × (height - 20)`** usable area. (3) **`height` does not clip** — overflow spills visibly below `fill`/`outline`. (4) Stacked `<p>` tags have **0 px gap** unless `paragraphSpace` or inline `margin-bottom` is set.

### `shape`

**Required**: `viewBox` (`[w, h]`), `path` (SVG `d` in `viewBox` space), `fixedRatio` (`boolean`), `fill` (color string), plus common geometry. **Words**: `text.content` (when `text` exists).

| Optional | Type / renderer behavior |
| --- | --- |
| `gradient` | `Gradient` SVG fill |
| `pattern` | `string` (image URL SVG pattern fill) |
| `outline` | `Outline` (non-scaling stroke) |
| `opacity` | `number` `0`–`1` (shape + label) |
| `flipH`, `flipV` | `boolean` (mirrors path; counter-mirrors `text` upright) |
| `shadow` | `Shadow` (`drop-shadow`) |
| `text` | `ShapeText` label — see below |
| `pathFormula` | One of 21 named shape formulas (recomputes `path` on resize) + optional `keypoints: number[]` |
| `special` | `boolean` (exporter hint; no visual effect) |

- **Fill precedence**: **`pattern` > `gradient` > `fill`**. Clear higher-precedence fields or patch the winner.
- **Resizing**: renderer scales `path` by `width / viewBox[0]` and `height / viewBox[1]`. Patch `width`/`height` and keep `viewBox` + `path` paired untouched — **never hand-edit `path` to resize**.
- **`ShapeText` (`text`)**: requires `content` (HTML), `defaultFontName`, `defaultColor`, `align` (`'top' | 'middle' | 'bottom'` — **vertical** anchor; horizontal alignment is `text-align` in HTML). Optional: `lineHeight` (`1.625`), `wordSpace` (`0` px), `paragraphSpace` (`5` px), `type` (unread metadata). 10 px inset unless imported with custom insets. Adding `text` to an unlabeled shape requires all four required `ShapeText` fields.

### `image`

**Required**: `src` (`string`), `fixedRatio` (`boolean`), plus common geometry. No words.

| Optional | Type / renderer behavior |
| --- | --- |
| `outline` | `Outline` following clip shape |
| `filters` | `{ blur?, brightness?, contrast?, grayscale?, saturate?, 'hue-rotate'?, sepia?, invert?, opacity? }` — **strings with units** (`"4px"`, `"120%"`, `"90deg"`) |
| `clip` | `{ range: [[x1, y1], [x2, y2]], shape }` — `range` in `0`–`100` percent; `shape` in `rect`, `rect2`, `rect3`, `roundRect`, `ellipse`, `triangle`, `triangle2`, `triangle3`, `rhombus`, `pentagon`, `hexagon`, `heptagon`, `octagon`, `chevron`, `point`, `arrow`, `parallelogram`, `parallelogram2`, `trapezoid`, `trapezoid2` (other names hide the image) |
| `radius` | `number` (px) — works **only** when `clip.shape` is a rect-type shape |
| `flipH`, `flipV` | `boolean` |
| `shadow` | `Shadow` |
| `colorMask` | color string overlay (opaque values hide the picture) |
| `softEdge` | `number` (px feathering) |
| `imageType` | `'pageFigure' \| 'itemFigure' \| 'background'` (unread metadata) |

- **`src` trap**: only `http:`, `https:`, `data:`, `blob:`, `/`, or `./` render directly. **Any other string is treated as an async image-generation placeholder** and shows a skeleton/error box forever if invented. Adjust `width`/`height` when swapping aspect ratios.

### `line`

**Required**: `left`, `top`, `width` (**stroke thickness in px, not length**), `start` (`[x, y]`), `end` (`[x, y]`), `style` (`'solid' | 'dashed' | 'dotted'`), `color`, `points` (`[startMarker, endMarker]`, each `'' | 'arrow' | 'dot'`, marker size `max(width, 2) × 3` px). **No `height` and no `rotate`.** No words.

- `start` and `end` are offsets from `(left, top)` (`start` is normally `[0, 0]`). Move via `left`/`top`; resize or re-aim via `start`/`end`.
- Optional: `shadow` (`Shadow`) and control points checked in precedence order **`broken` (`[x, y]`) > `broken2` (`[x, y]`) > `curve` (`[x, y]`) > `cubic` (`[[x1, y1], [x2, y2]]`)** — first present wins; `remove` stale ones when switching.

### `latex`

**Required**: `latex` (LaTeX source), plus common geometry. **Source**: `latex`.

- Optional: `html` (KaTeX snapshot — **what the renderer paints**), `align` (`'left' | 'center' | 'right'`, default `'center'`), `color` (inherited by KaTeX glyphs), `fixedRatio` (`boolean`), and legacy fallback `path` (`string`) + `viewBox` (`[w, h]`) + `strokeWidth` (`number`) (used **only** when `html` is absent and **both** `path` and `viewBox` exist).
- **`html` beats `latex`**: the renderer never reads `latex` directly. **Always patch `latex`** so the server re-renders KaTeX `html` (display mode; empty output removes `html`; syntax errors pass validation and render visible red error text on the slide). Size `width × height` tightly so classroom playback does not over-enlarge short formulas.

## Prose HTML and inline CSS (`text.content` and `shape.text.content`)

`content` is injected as raw `innerHTML` with no tag or CSS allow-list. Cascade order: global CSS reset (zeroes `margin`, `padding`, `border` on all tags) → `.slide-renderer-prose` (`paragraphSpace` on `<p>:not(:last-child)` + `!important` list markers/indent) → container defaults (`defaultColor`, `defaultFontName`, `lineHeight`, `wordSpace`) → inline `style`.

- **Flattened by reset (inert without inline `style`)**: `<h1>`–`<h6>` (**inert** — `font-size: inherit; font-weight: inherit`), `<p>` (0 margin), `<a>` (`color: inherit; text-decoration: inherit` — looks like body text), `<blockquote>`, `<table>` (borderless).
- **Active tags**: `<strong>`/`<b>` (`bolder`), `<em>`/`<i>`, `<u>`, `<s>`/`<strike>`/`<del>`, `<sub>`/`<sup>` (75%, excluded from line-height), `<small>` (80%), `<mark>` (yellow highlight + **forces black text**), `<code>`/`<pre>` (monospace `1em`; `<pre>` preserves whitespace/newlines), `<br>`, `<span>`/`<div>`.
- **Lists (`<ul>`/`<ol>`/`<li>`)**: `.slide-renderer-prose` restores disc/decimal markers and `1.5rem` indent with `!important` (inline `padding` and `list-style` shorthand cannot override; set `list-style-type` on `<ul>`/`<ol>`, or write `<p>· Item</p>` for custom spacing).
- **Inline CSS rules**:
  - `color`, `font-family`, `line-height`, `letter-spacing`, and `<p>` `margin-bottom` override element defaults.
  - `text-align` is the **only** horizontal text alignment control.
  - Raw newlines collapse to spaces without `<br>`, `<pre>`, or `white-space: pre-wrap` / `pre-line`.
  - **PPTX export rules**: write **`font-size` in `px`** (`1.5em` integer-parses as `1`) and **`font-weight: bold`** (`700` exports as normal weight). See [`references/export-and-parity.md`](references/export-and-parity.md) for dropped CSS properties.
  - Unknown tags/attributes sit unstyled or ignored in the DOM, whereas malformed tag nesting (`<p><div>…`) is silently repaired by the HTML parser and breaks layout. Avoid clipping layout CSS (`position`, `overflow`), `<script>` / inline event handlers, and inline `<img>` (use an `image` element).

## Quick reference

`N` is the 0-based index in `/content/canvas/elements`. Read [`references/specialized-elements.md`](references/specialized-elements.md) before writing starred (`*`) types.

| Type | Words / data field | Common leaf pointers |
| --- | --- | --- |
| `text` | `content` (HTML) | `/content/canvas/elements/N/content` · `…/N/defaultColor` · `…/N/height` |
| `shape` | `text.content` (HTML) | `/content/canvas/elements/N/text/content` · `…/N/fill` · `…/N/text/defaultColor` |
| `image` | — | `/content/canvas/elements/N/src` · `…/N/width` · `…/N/clip/range` |
| `line` | — (**no** `height`/`rotate`) | `/content/canvas/elements/N/end` · `…/N/color` · `…/N/points/1` |
| `latex` | `latex` (source; `html` paints) | `/content/canvas/elements/N/latex` · `…/N/align` · `…/N/width` |
| `chart` * | `data.labels[]`, `data.legends[]`, `data.series[][]` | `/content/canvas/elements/N/data/labels/2` · `…/N/data/series/0/2` · `…/N/chartType` |
| `table` * | `data[row][col].text` (HTML, no `\n`) | `/content/canvas/elements/N/data/0/0/text` · `…/N/data/0/0/style/color` · `…/N/colWidths` |
| `code` * | `lines[].content` (plain escaped text) | `/content/canvas/elements/N/lines/1/content` · `…/N/language` · `…/N/fontSize` |
| `video` * | — (`src` or `mediaRef`) | `/content/canvas/elements/N/src` · `…/N/poster` · `…/N/width` |
| `audio` * | — (not for narration) | `/content/canvas/elements/N/src` · `…/N/loop` · `…/N/color` |

**Precedence rules (patching a lower-precedence field changes nothing visible)**:
- Shape fill: `pattern` > `gradient` > `fill`
- Formula: `html` > `path` + `viewBox` (`latex` never paints directly; patch `latex` to regenerate `html`)
- Canvas background: `background.type` selects `color`, `image`, or `gradient`
- Line path: first present among `broken` > `broken2` > `curve` > `cubic`
- Rich text: inline `style` in `content` > element `defaultColor` / `defaultFontName` / `lineHeight` / `wordSpace` > `canvas.theme.fontColor` / `fontName`
- Table cells: `cell.style.backcolor` / `cell.style.color` > table `theme` banding

## Where this sits

- **`slide-craft`** defines visual design rules — margins, text-height tables, type scale, contrast, spacing, and element-type choice.
- **`page-clone`** and **`pro-editing`** are the procedures that call the edit tools and sequence verification.
- **`style-clone`** copies layouts across a deck and uses this reference for leaf content rewrites.

## Hard rules

- Read `detail:"source"` before every patch and again afterward; never build patches from `detail:"tree"`.
- Read [`references/specialized-elements.md`](references/specialized-elements.md) before creating or patching any `chart`, `table`, `code`, `video`, or `audio` element.
- Patch the smallest leaf under `/content/canvas/`; rewrite `/content/canvas/elements` whole only for z-order restacking (preserving every `id` and `id → type` pair).
- Use `add_element` (without `id`) and `delete_element` for element creation and removal.
- Check precedence before patching visual fields — patch or remove the winner, not an overridden default.
- Nothing filters HTML or normalizes values; a rejected atomic batch changes nothing.

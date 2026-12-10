# Specialized slide elements (`chart`, `table`, `code`, `video`, `audio`)

Field-level schema contracts and renderer truths for the five specialized slide
element types under `/content/canvas/elements/N`. Every type below also carries
the common element geometry (`id`, `type`, `left`, `top`, `width`, `height`,
`rotate`) and optional editor metadata (`lock`, `groupId`, `link`, `name`)
defined in `SKILL.md`. All element objects are closed (`additionalProperties: false`).

## `chart`

**Required**: `chartType`, `data`, `themeColors`, plus common geometry.
**Words live in**: `data.labels[]` and `data.legends[]`. Numbers live in `data.series[][]`.

| Field | Required | Type / allowed values | Notes |
| --- | --- | --- | --- |
| `chartType` | yes | `'bar' \| 'column' \| 'line' \| 'pie' \| 'ring' \| 'area' \| 'radar' \| 'scatter'` | Closed union — see orientation and dataset mapping below |
| `data` | yes | `{ labels: string[], legends: string[], series: number[][] }` | One `series` row per legend, one number per label (except `pie`, `ring`, `scatter`) |
| `themeColors` | yes | `string[]` | Series palette in order |
| `options` | no | `{ lineSmooth?: boolean, stack?: boolean }` | `lineSmooth`: `line` / `area`; `stack`: `bar` / `column` / `line` / `area` |
| `fill` | no | color string | Chart box background |
| `outline` | no | `{ style?: 'solid' \| 'dashed' \| 'dotted', width?: number, color?: string }` | Rectangular border at box bounds |
| `textColor` | no | color string | Axis labels, legend text, and data labels |
| `lineColor` | no | color string | Grid split lines |

### Dataset interpretation by `chartType`

| `chartType` | Visual orientation / shape | `data.labels` | `data.series` |
| --- | --- | --- | --- |
| `bar` | **Vertical** columns (categories on x-axis) | x-axis categories | One row per legend |
| `column` | **Horizontal** bars (categories on y-axis) | y-axis categories | One row per legend |
| `line` | Line chart | x-axis categories | One row per legend |
| `area` | Filled area line chart | x-axis categories | One row per legend |
| `pie` | Pie (radius 70%) | Slice names | **Only `series[0]` is read** (one value per label) |
| `ring` | Donut (radii 40%–70%) | Slice names | **Only `series[0]` is read** |
| `radar` | Radar polygon chart | Spoke names | One polygon per legend |
| `scatter` | Cartesian scatter plot | Unused | **`series[0]` is x, `series[1]` is y** (if `series[1]` is absent, `y = x`) |

### Renderer truths and traps

- **`bar` is vertical and `column` is horizontal** — the type names are inverted relative to everyday chart terminology.
- **`scatter` pairs two series as coordinates** (`series[0]` = x, `series[1]` = y), not two separate series.
- **Legend visibility**: drawn only when `series.length > 1`, except `pie` and `ring`, which always draw a legend.
- **Empty `series` renders nothing**: if `series` is empty, the renderer draws a blank box with no axes.
- **Dimension mismatch is unchecked**: schema validation does not verify `series[i].length === labels.length`.
- **Leaf patching**: relabel or update one datum via `/content/canvas/elements/N/data/labels/2` or `/content/canvas/elements/N/data/series/0/2` instead of replacing `data`.

## `table`

**Required**: `colWidths`, `cellMinHeight`, `outline`, `data`, plus common geometry.
**Words live in**: `data[row][col].text` (`/content/canvas/elements/N/data/R/C/text`).

| Field | Required | Type / allowed values | Notes |
| --- | --- | --- | --- |
| `colWidths` | yes | `number[]` | **Ratios summing to `1`**. Column width in px = `colWidths[i] × width` |
| `cellMinHeight` | yes | `number` (px) | Fallback minimum row height; taller wrapped content still expands the row |
| `rowHeights` | no | `number[]` (px) | Per-row minimum height overriding `cellMinHeight`; wrapped text can still expand it |
| `outline` | yes | `{ style?: 'solid' \| 'dashed' \| 'dotted', width?: number, color?: string }` | Default grid border when a cell has no `borders`. Missing `width` → `1` px; missing `color` → `black` |
| `theme` | no | `{ color: string, rowHeader: boolean, rowFooter: boolean, colHeader: boolean, colFooter: boolean }` | Table banding — see precedence below |
| `data` | yes | `TableCell[][]` | Row-major 2D cell grid |

### `TableCell` structure

`{ id, colspan, rowspan, text, style?, padding?, vAlign?, borders? }`

- **Required cell fields**: `id` (`string`), `colspan` (`number`), `rowspan` (`number`), `text` (`string`). Standard unmerged cells use `colspan: 1, rowspan: 1`.
- **`style`** (optional): `{ bold?: boolean, em?: boolean, underline?: boolean, strikethrough?: boolean, color?: string, backcolor?: string, fontsize?: string, fontname?: string, align?: 'left' | 'center' | 'right' | 'justify' }`. Note: `fontsize` is a **string with its CSS unit** (e.g. `"14px"`), not a number.
- **`padding`** (optional): CSS padding string (e.g. `"5px"` or `"3px 6px"`). **No implicit default** — omitting `padding` renders zero cell inset.
- **`vAlign`** (optional): `'top' | 'middle' | 'bottom'`. Aligns text inside the declared minimum row-height content box; if browser wrapping stretches the row taller, that inner box remains vertically centered in the stretched cell.
- **`borders`** (optional): per-side border overrides (`top`, `bottom`, `left`, `right`). If present on a cell, **only** the defined sides are drawn and omitted sides stay bare; if `borders` is absent, all four sides inherit table `outline`.

### Renderer truths and traps

- **Address `/data/R/C/text`, never the row or grid**, when editing copy. Rewriting rows risks dropping cell `id`, `colspan`, `rowspan`, or `style`.
- **Cell HTML dialect**: `text` is injected as raw HTML with `line-height: 1` and **no `white-space` preservation**. A raw `\n` in `text` collapses to a space; use `<br/>` for line breaks. Put typography and fills in `cell.style` (which PPTX export also reads) rather than inline HTML `style`.
- **`theme` banding and precedence**: `rowHeader` fills row `0` with `theme.color` and white text; `rowFooter` does the same on the last row; `colHeader` / `colFooter` tint the first / last column at 30% alpha of `theme.color`; remaining even rows get 10% alpha. **A cell's own `style.backcolor` and `style.color` override all `theme` banding.**
- **Merged cells are fragile**: for any merge (`colspan > 1` or `rowspan > 1`), `data[r]` must contain **only** the top-left cell and **omit** the spanned slot positions. Leaving a placeholder cell at a spanned coordinate shifts subsequent cells out of place. Prefer unmerged tables; on inherited merged tables, patch only `text` and never edit `colspan` or `rowspan`.
- **`detail:"text"` projection**: joins cells with ` | `.

## `code`

**Required**: `language`, `lines`, plus common geometry.
**Words live in**: `lines[].content` (`/content/canvas/elements/N/lines/K/content`).

| Field | Required | Default | Type / notes |
| --- | --- | --- | --- |
| `language` | yes | — | `string` — syntax highlighting key (see exact supported set below) |
| `lines` | yes | — | `{ id: string, content: string }[]` — one entry per line, **no trailing `\n`** |
| `fileName` | no | none | `string` — header caption rendered above the code block |
| `showLineNumbers` | no | `true` | `boolean` — gutter line numbers |
| `fontSize` | no | `14` | `number` (px) |

### Renderer truths and traps

- **Plain escaped text**: `lines[K].content` is HTML-escaped before rendering (`<`, `>`, `&` display literally; HTML tags are shown as source characters, never parsed).
- **Line mutations and `id` stability**:
  - Edit one line in place via `/content/canvas/elements/N/lines/K/content`.
  - Delete one line via `op: "remove"` on `/content/canvas/elements/N/lines/K` (splices the array).
  - Insert or reorder lines by `set`ting `/content/canvas/elements/N/lines` whole. Only `add_element` mints server ids, so choose non-colliding ids for new lines (`"L1"`, `"L2"`, …) and **preserve existing line `id`s** (typing animations and line diffs bind to them).
- **Supported highlight keys (exact strings)**:
  `python`, `javascript`, `typescript`, `json`, `go`, `rust`, `java`, `c`, `cpp`, `html`, `css`, `bash`, `sql`, `yaml`, `markdown`, `jsx`, `tsx`.
  **Any other value (such as `"py"`, `"js"`, or `"sh"`) passes schema validation but renders as unhighlighted plain text.**

## `video`

**Required**: `autoplay`, at least one source (`src` or `mediaRef`), plus common geometry. No teaching text.

| Field | Required | Type / notes |
| --- | --- | --- |
| `src` | conditional | `string` — concrete URL (`http:`, `https:`, `data:`, `blob:`, `/`, `./`) or generation placeholder |
| `mediaRef` | conditional | `string` — generated-video asset reference |
| `autoplay` | yes | `boolean` — required by schema, **ignored in playback** (waits for `play_video` action or user click) |
| `poster` | no | `string` — preview frame URL; a generated video task's own poster overrides this field |
| `ext` | no | `string` — format hint when `src` carries no file extension |

- **Source precedence**: a concrete `src` renders directly; otherwise `mediaRef` (or a non-concrete `src`) is treated as an async generation reference and renders a skeleton or error state until resolved.

## `audio`

**Required**: `src`, `fixedRatio`, `color`, `loop`, `autoplay`, plus common geometry. Optional: `ext` (`string`). No teaching text.

- The renderer draws a click-to-play speaker button tinted in `color`, honors `loop`, and **ignores `autoplay`**.
- **Never use an `audio` element for spoken slide narration.** Classroom narration belongs in `scene.actions` (`type: "speech"`).

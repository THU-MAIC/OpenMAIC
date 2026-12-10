# Playback actions field reference

Actions are the ordered playback verbs at `scene.actions` (separate from
`scene.content`, which defines static page structure). Derived from the shared
`@openmaic/dsl` `Action` union, `applyActionEdit`, and the scene validators.

## Root and common fields

`scene.actions` is optional; an absent array and `[]` both mean no playback
actions run. Array order is playback order. Every action variant carries:

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `id` | `string` | yes | Stable action identity |
| `type` | action-type union | yes | Variant discriminator |
| `title` | `string` | no | Authoring/display metadata |
| `description` | `string` | no | Authoring/display metadata |

The runtime validator checks `id`, known `type`, and each variant's required
fields. The cross-language JSON Schema is stricter on optional fields, whereas
the interactive/PBL app write boundary does not currently run that full JSON
Schema — preserve known fields and do not invent undocumented nested keys.

## Slide pointer and video actions (`SLIDE_ONLY_ACTIONS`)

| `type` | Required fields | Optional fields | Notes |
| --- | --- | --- | --- |
| `spotlight` | `elementId: string` | `dimOpacity: number` | Dims surroundings to focus one slide element |
| `laser` | `elementId: string` | `color: string` | Points at one slide element |
| `play_video` | `elementId: string` | — | Triggers playback on a slide `video` element |

- Validation does **not** verify that `elementId` exists or names the right slide element type; cross-check `scene.content.canvas.elements`.
- These variants belong to `SLIDE_ONLY_ACTIONS`; never attach them to non-slide scenes even though `scene.actions` is generically typed.

## Speech

| `type` | Field | Type | Required | Meaning |
| --- | --- | --- | --- | --- |
| `speech` | `text` | `string` | yes | Narration copy |
| `speech` | `audioId` | `string` | no | Synthesized TTS asset reference |
| `speech` | `audioInvalidated` | `boolean` | no | Blocks legacy derived-id audio fallback after invalidation |
| `speech` | `voice` | `string` | no | Voice hint/binding |
| `speech` | `speed` | `number` | no | Synthesis/playback speed |

- Changing an existing speech action's `text` via `patch_stage` automatically clears stale `audioId` (and historical `audioUrl`). The updated line plays silently until `generate_tts` runs on the scene.
- If a single atomic `patch_stage` batch writes both new `text` and a known new `audioId`, place the `text` op **first** and the `audioId` op **second** (stale-audio cleanup fires during the `text` op).

## Whiteboard lifecycle, drawing, and code actions

| `type` | Required fields | Optional fields | Contract notes |
| --- | --- | --- | --- |
| `wb_open` | — | — | Opens whiteboard overlay |
| `wb_close` | — | — | Closes whiteboard overlay |
| `wb_clear` | — | — | Clears current whiteboard elements |
| `wb_delete` | `elementId: string` | — | Deletes a whiteboard element by id |
| `wb_draw_text` | `content: string`, `x: number`, `y: number` | `elementId: string`, `width: number`, `height: number`, `fontSize: number`, `color: string` | Draws text on whiteboard |
| `wb_draw_shape` | `shape: 'rectangle' \| 'circle' \| 'triangle'`, `x: number`, `y: number`, `width: number`, `height: number` | `elementId: string`, `fillColor: string` | Draws primitive shape |
| `wb_draw_chart` | `chartType: 'bar' \| 'column' \| 'line' \| 'pie' \| 'ring' \| 'area' \| 'radar' \| 'scatter'`, `x: number`, `y: number`, `width: number`, `height: number`, `data: { labels: string[], legends: string[], series: number[][] }` | `elementId: string`, `themeColors: string[]` | Series/label dimensions are not validated |
| `wb_draw_latex` | `latex: string`, `x: number`, `y: number` | `elementId: string`, `width: number`, `height: number`, `color: string` | LaTeX syntax is not parsed at write time |
| `wb_draw_table` | `x: number`, `y: number`, `width: number`, `height: number`, `data: string[][]` | `elementId: string`, `outline: { width: number, style: string, color: string }`, `theme: { color: string }` | When `outline` is present, all three keys are required (`style` is an open `string`, not slide table's closed union); when `theme` is present, `color` is required |
| `wb_draw_line` | `startX: number`, `startY: number`, `endX: number`, `endY: number` | `elementId: string`, `color: string`, `width: number`, `style: 'solid' \| 'dashed'`, `points: ['', 'arrow'] \| ['arrow', ''] \| ['arrow', 'arrow'] \| ['', '']` | Endpoints are flat numeric coordinates |
| `wb_draw_code` | `language: string`, `code: string`, `x: number`, `y: number` | `elementId: string`, `width: number`, `height: number`, `fileName: string` | `language` is an open string; highlighting depends on consumer |
| `wb_edit_code` | `elementId: string`, `operation: 'insert_after' \| 'insert_before' \| 'delete_lines' \| 'replace_lines'` | `lineId: string`, `lineIds: string[]`, `content: string` | Persisted union does not encode per-operation required optionals; inspect a working action or whiteboard runtime before constructing |

The data contract does not enforce whiteboard lifecycle sequence — opening before drawing, deleting only existing `elementId`s, and closing afterward are authoring responsibilities.

## Discussion and widget actions

| `type` | Required fields | Optional fields | Contract notes |
| --- | --- | --- | --- |
| `discussion` | `topic: string` | `prompt: string`, `agentId: string` | Does not verify `agentId` belongs to the stage roster |
| `widget_highlight` | `target: string` | `content: string` | `target` selector/id grammar is widget-owned |
| `widget_setState` | `state: Record<string, unknown>` | `content: string` | `state` payload is open and owned by the widget |
| `widget_annotation` | `target: string` | `content: string` | `target` is widget-owned and unvalidated by stage schema |
| `widget_reveal` | `target: string` | `content: string` | `target` is widget-owned and unvalidated by stage schema |

## Scheduling categories and visible-text projection

- **Authoritative scheduling lists**: `@openmaic/dsl` exports `FIRE_AND_FORGET_ACTIONS`, `SLIDE_ONLY_ACTIONS`, and `SYNC_ACTIONS`. Scheduling behavior follows those runtime lists rather than action-name heuristics.
- **`read_stage detail:"text"` includes**: common `title` and `description`; `speech.text`; `discussion.topic` and `prompt`; `wb_draw_text.content`; `wb_draw_code.code` and `fileName`; `widget_highlight` / `widget_annotation` / `widget_reveal` `target` and `content`; and `widget_setState.content` (excluding open `state` JSON). Geometry, ids, answer-like `state`, `audioId`, and colors are `detail:"source"`-only.

## Generic pointer behavior

Action pointers are rooted at the scene (`/actions/0/text`, `/actions/1/elementId`, `/actions/2/dimOpacity`). Array indices are positional, not stable identity — locate the target action by `id` in fresh `detail:"source"` before writing.

- `set` updates a leaf or adds an optional key; `remove` deletes an optional key or splices an action at `/actions/N`.
- `patch_stage` has no dedicated action-insert op: inserting or reordering actions requires `set`ting the complete `/actions` array, preserving existing `id`s and assigning unique non-colliding `id`s to new actions.

## Common rejection reasons and semantic pitfalls

**Rejected by `patch_stage`**:
- Path starts with `/content/actions` instead of `/actions`.
- Stale array index or path crossing a scalar / missing intermediate object.
- Removing a required variant field, or changing `type` without supplying its required fields.
- `set` missing `value` or `remove` carrying `value`.

**Accepted by schema but broken at runtime**:
- `elementId` missing from `canvas.elements` or whiteboard state; widget `target` missing from widget DOM/state; `discussion.agentId` missing from stage roster.
- Speech `text` edited without running `generate_tts`.
- Whiteboard draw/edit ordered before `wb_open`.
- Duplicate action `id`s or unintended narration timing shifts after whole-array `/actions` rewrites.

## Hard rules

- Match actions by `id` in fresh `detail:"source"`, then address by current array index.
- Preserve existing action `id`s when editing or reordering, and ensure new `id`s are unique.
- Run `generate_tts` after modifying speech `text`.
- Cross-check every `elementId`, `agentId`, and widget `target` against its owning structure.
- Rewrite `/actions` whole only when a leaf `set`/`remove` cannot express the change.
- Read `detail:"source"` back after every write.

# Interactive and widget field reference

Describes `scene.content` when `scene.type` is `'interactive'`. Derived from the
shared interactive contract, the six app `WidgetConfig` variants,
`applyWidgetEdit`, and `validateAppScene`.

## Live activity state

For a new HTML activity, wrap the activity in one `id="experiment"` element.
The platform supplies the publisher on write. In an inline script, directly call `publishState({summary, state})`
on initial render and after semantic changes including reset and teacher actions.
Use a student-readable summary and current visible state. Exclude hidden answers
and private input. Preserve custom publishers when editing. Never add a second
publisher. Repair runtime feedback with `patch_stage` before moving on.

## Interactive content root and discriminator

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `type` | `'interactive'` | yes | Must match `scene.type` |
| `html` | `string` | conditional | Complete HTML document rendered via iframe `srcDoc` |
| `url` | `string` | conditional | Iframe `src` fallback used only when `html` is absent |
| `widgetType` | `WidgetType` | no | Top-level/historical widget discriminator |
| `widgetConfig` | `WidgetConfig` | no | Typed Ultra-mode widget configuration |

- At least one of `html` or `url` must be present as a string (`""` is accepted for historical documents). When both exist, `html` drives `srcDoc` and `url` is fallback-only.
- `patch_stage` closes `scene.content` to these five keys. Below `widgetConfig`, the runtime validator remains intentionally tolerant for historical documents — treat the TypeScript `WidgetConfig` union below as the authoritative authoring contract.
- **Legal `WidgetType` / `widgetConfig.type` values**: `simulation` · `diagram` · `code` · `game` · `visualization3d` · `procedural-skill`.
- Raw JSON Pointers can modify `widgetType` and `widgetConfig.type` independently; keep both discriminators identical whenever both exist.

## `WidgetConfig` variants (`/content/widgetConfig/...`)

### `simulation`

- **Required**: `type: 'simulation'`, `concept: string`, `description: string`, `variables: SimulationVariable[]`.
- **`SimulationVariable`**: required `name: string`, `label: string`, `min: number`, `max: number`, `default: number`; optional `unit: string`, `step: number`.
- **Optional**: `presets: { name: string, variables: Record<string, number> }[]`.
- **Unchecked semantics**: ensure `min <= default <= max`, `step > 0`, and every preset variable key matches a declared `variables[].name`.

### `diagram`

- **Required**: `type: 'diagram'`, `diagramType: 'flowchart' | 'mindmap' | 'hierarchy' | 'system'`, `description: string`, `nodes: DiagramNode[]`, `edges: DiagramEdge[]`.
- **`DiagramNode`**: required `id: string`, `label: string`; optional `position: { x: number, y: number }`, `details: string`, `type: 'default' | 'decision' | 'start' | 'end'`.
- **`DiagramEdge`**: required `id: string`, `from: string`, `to: string`; optional `label: string`.
- **Optional**: `revealOrder: string[]` (node ids in reveal sequence).
- **Unchecked semantics**: verify every edge `from`/`to` and `revealOrder` entry exists in `nodes`.

### `code`

- **Required**: `type: 'code'`, `language: 'python' | 'javascript' | 'typescript' | 'java' | 'cpp'`, `description: string`, `starterCode: string`, `testCases: CodeTestCase[]`, `hints: string[]`, `solution: string`.
- **`CodeTestCase`**: required `id: string`, `input: string`, `expected: string`; optional `description: string`, `isHidden: boolean`.
- **Search and validation notes**: `solution` and hidden test fields are omitted from `detail:"text"` (use `grep_stage scope:"source"`). Test-case `id` uniqueness and code syntax are not checked by the write validator.

### `game`

- **Required**: `type: 'game'`, `gameType: 'quiz' | 'puzzle' | 'strategy' | 'card'`, `description: string`, `scoring: { correctPoints: number, speedBonus?: number, comboMultiplier?: number, penalty?: number }`.
- **Optional `questions`** (`GameQuestion[]`): required `id: string`, `question: string`, `type: 'single' | 'multiple'`, `options: string[]`, `correct: number | number[]`; optional `explanation: string`, `points: number`. The schema type does not specify whether `correct` is 0-based, 1-based, or an option id — inspect a working game scene before editing and preserve its convention.
- **Optional `achievements`**: `{ id: string, name: string, description: string, icon: string, condition: string }[]` (`condition` expression grammar is renderer-defined).

### `visualization3d`

- **Required**: `type: 'visualization3d'`, `visualizationType: 'molecular' | 'solar' | 'anatomy' | 'geometry' | 'physics' | 'custom'`, `description: string`, `objects: Visualization3DObject[]`.
- **`Visualization3DObject`**: required `id: string`, `type: 'sphere' | 'box' | 'cylinder' | 'cone' | 'torus' | 'plane' | 'custom'`; optional `name: string`, `position: { x, y, z }`, `rotation: { x, y, z }`, `scale: number | { x, y, z }`, `children: Visualization3DObject[]`, `material: { type: 'basic' | 'lambert' | 'phong' | 'standard' | 'emissive', color?: string, emissive?: string, wireframe?: boolean, transparent?: boolean, opacity?: number }`, `animation: { type: 'orbit' | 'rotate' | 'bounce' | 'pulse', speed?: number, axis?: 'x' | 'y' | 'z' }`.
- **Optional root fields**:
  - `interactions`: `{ type: 'orbit' | 'zoom' | 'pan' | 'slider' | 'button' | 'toggle', target?: string, label?: string, param?: string, min?: number, max?: number, default?: number, step?: number }[]`
  - `camera`: `{ position: { x, y, z }, target: { x, y, z }, fov: number }`
  - `lighting`: ambient, directional, and point light definitions (`color: string`, `intensity: number`, optional `{ x, y, z }`)
  - `presets`: `{ name: string, description?: string, state: Record<string, unknown> }[]`
- **Renderer note**: units, coordinate handedness, numeric ranges, and `custom` object payloads are renderer-defined — inspect renderer code rather than guessing values.

### `procedural-skill`

- **Required**: `type: 'procedural-skill'`, `task: string`, `description: string`, `steps: ProceduralSkillStep[]`.
- **`ProceduralSkillStep`**: required `id: string`, `title: string`, `description: string`; optional `tools: string[]`, `successCriteria: string[]`.
- **Optional root fields**: `tools: string[]`, `successCriteria: string[]`.
- **Unchecked semantics**: step `id` uniqueness, step tool membership in root `tools`, and criterion checkability are not enforced by validation.

## HTML branch and `str_replace` rules

`/content/html` is a standalone HTML document rendered through iframe `srcDoc`
(not the slide prose HTML dialect). `patch_stage` stores the string verbatim
after structural validation. `read_stage detail:"text"` strips `<script>` and
`<style>` blocks plus HTML tags and collapses whitespace for text search; it is
a search projection, not a sanitizer, and iframe sandbox/CSP/network policies
are not defined by this schema.

### Editing `/content/html` and long strings with `str_replace`

Never rewrite a multi-kilobyte `/content/html` document with `op: "set"` for a
localized edit — re-emitting the full document wastes tokens and risks silent
corruption.

1. Read `detail:"source"` (or locate with `grep_stage scope:"source"`) to get the exact substring in `/content/html`.
2. Patch with a short unique anchor:
   `{ "op": "str_replace", "path": "/content/html", "oldText": "<unique anchor>", "newText": "<replacement>" }`
3. Verify with `read_stage detail:"source"` and `grep_stage` (confirming old text is gone and new text is present).

**`str_replace` constraints**:
- `oldText` must match **exactly once** in the stored string (0 matches fails with hit count; >1 matches fails unless you lengthen `oldText` or pass `replaceAll: true`).
- `newText: ""` deletes the matched anchor.
- Neither `oldText` nor `newText` may contain a `<… bytes omitted: …>` read-side media placeholder.
- Reserve `op: "set"` on `/content/html` for full-document replacement only.

## Common pitfalls

- `widgetType` and `widgetConfig.type` diverge, or `type` is changed without supplying the new variant's required fields.
- Pointer omits `/content` prefix (`/widgetConfig/...` instead of `/content/widgetConfig/...`).
- Rewriting `/content/widgetConfig` whole and dropping historical extension fields instead of patching a leaf.
- Out-of-range simulation `default`, broken diagram edge/reveal node ids, or guessed game `correct` indexing.
- Expecting `detail:"text"` to surface hidden code tests or `solution` (use `grep_stage scope:"source"`).
- Assuming write acceptance implies renderer validity (the historical runtime validator is permissive below `widgetConfig`).

## Hard rules

- Keep `scene.type`, `content.type`, `widgetType`, and `widgetConfig.type` consistent.
- Patch leaves (`/content/widgetConfig/description`, `/content/widgetConfig/variables/0/max`) and use `str_replace` on `/content/html`; do not rewrite whole configs or large HTML strings for localized edits.
- Author to the full TypeScript `WidgetConfig` contract even where historical runtime validation is tolerant.
- Use `grep_stage scope:"source"` for hidden tests, `solution`, ids, and widget state.
- Read `detail:"source"` back after every write.

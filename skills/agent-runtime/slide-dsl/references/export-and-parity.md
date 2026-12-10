# Surface parity and PPTX export reference

Every OpenMAIC slide surface renders through `@openmaic/renderer` (and its
`.slide-renderer-prose` stylesheet): page thumbnails (`SlideThumbnail`),
classroom playback, the whiteboard overlay, and `@openmaic/editor`. Load this
reference when diagnosing visual mismatches between thumbnails, classroom
playback, snapshots, or exported `.pptx` decks.

## Thumbnail vs. classroom playback parity

Thumbnails and classroom playback share the same DOM renderer and differ only in
four sizing rules:

| Feature | Page thumbnails | Classroom playback, whiteboard, and editor |
| --- | --- | --- |
| `text.vAlign` (`top` / `middle` / `bottom`) | Honored inside the declared `height` | **Ignored — text always anchors at `top`** |
| Imported `text` insets | Default 10 px padding is omitted when imported `content` carries its own insets | Default 10 px padding is always applied (`(width - 20) × (height - 20)` usable box); `shape.text` preserves imported insets when present, else 10 px |
| `latex` scaling | Shrinks oversized formulas to fit `width × height`; never enlarges | Shrinks oversized formulas **and scales small formulas up** to fill `width × height` (oversized boxes make short formulas huge) |
| `image` sizing | Scaled directly to box | Constrained within declared box `width` |

## Snapshot cropping and non-playback fields

- **Canvas boundary cropping**: the live DOM does not clip elements placed outside `0..1000 × 0..562.5`, and `text` elements do not clip vertical overflow past `height` (though `fill` and `outline` stop at `height`). Snapshot and export captures crop strictly at `1000 × 562.5`, so off-canvas coordinates lose content.
- **Editor-only / export-only fields**:
  - `canvas.animations`: stored and edited in Pro mode; **never played in classroom playback**.
  - Element `link` (`{ type, target }`): stored and exported to PPTX; **not clickable in playback**.
  - `video.autoplay` and `audio.autoplay`: required booleans in schema; **ignored in playback**.
  - `theme.backgroundColor`, `theme.themeColors`, `theme.outline`, `theme.shadow`: editor authoring defaults for new elements; **not painted on existing elements** (only `theme.fontColor` and `theme.fontName` are inherited by the element wrapper).

## PPTX export HTML and CSS subset

Browser playback injects `text.content` and `shape.text.content` as raw
`innerHTML`, so any valid CSS property renders on screen. The **Export to PPTX**
pipeline parses HTML into PowerPoint text runs and supports only a fixed subset:

### Consumed by PPTX export

- **Inline CSS properties**:
  - `font-size` — parsed with an **integer `px` parser** and converted to `pt`
  - `font-weight` — mapped to bold **only for the literal string `bold`**
  - `font-style` (`italic`)
  - `font-family`
  - `color`
  - `background-color` (mapped to PowerPoint text highlight)
  - `text-decoration` / `text-decoration-line` (`underline`, `line-through`)
  - `vertical-align` (`super`, `sub`)
  - `text-align` (`left`, `center`, `right`, `justify`)
- **HTML tags and attributes**:
  - Inline: `<strong>`, `<b>`, `<em>`, `<i>`, `<sup>`, `<sub>`, `<a href>`, `<br>`
  - Lists and blocks: `<ul>`, `<ol>`, `<li>`, block breaks after `<p>`, `<div>`, `<li>`, and `data-indent` on `<p>`

### Ignored (dropped) by PPTX export

- `line-height`, `letter-spacing`, `white-space`, `margin`, `margin-bottom`, `padding`, `text-indent`, `opacity`, `text-transform`, CSS gradients (`background`), `-webkit-text-fill-color`, `mask-image`, and layout properties (`display`, `position`, `overflow`). These render in browser playback and disappear in the exported `.pptx`.

### Four export rules to follow when authoring HTML

1. **Write `font-size` in `px`**, never `em` or `rem` (`1.5em` integer-parses as `1`).
2. **Write `font-weight: bold`** (or `<strong>`), never `font-weight: 700` (numeric weights export as normal weight).
3. **Style table cells through `data[r][c].style`**, not inline HTML `style` attributes inside `data[r][c].text`, so cell fonts, colors, and fills survive PPTX export.
4. **Element color fields** (`defaultColor`, `fill`, `line.color`, `cell.style.color`) accept any CSS color string on screen and are converted automatically by the exporter.

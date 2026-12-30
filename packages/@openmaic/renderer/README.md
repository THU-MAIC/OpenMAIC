# @openmaic/renderer

React component for rendering PPTist-style `Slide` JSON. Extracted from [OpenMAIC](https://github.com/THU-MAIC/OpenMAIC).

> `@openmaic/renderer` is the read-only canvas package. Editing lives in the
> separate `@openmaic/editor` package, which depends on this renderer.

## Malformed persisted tables

Read-only table rendering uses the DSL normalizer to check row, cell and column-width
structure. A table that cannot be safely rendered is omitted, so an invalid table
in a lazily loaded thumbnail does not crash the classroom. Other elements remain
visible; the renderer does not rewrite stored data or infer missing table layout.
Producers should normalize their input before saving it.

## Migrating from 0.0.x

Version `0.1.0` removes the experimental `@openmaic/renderer/editing` subpath.
Install `@openmaic/editor` and migrate editing imports to its explicit layers:

```ts
import { EditableSlideCanvas } from '@openmaic/editor/react';
import { EditableSlideCanvasWithUI } from '@openmaic/editor/ui';
```

Read-only rendering imports from `@openmaic/renderer` are unchanged.

## Install

```bash
pnpm add @openmaic/renderer
# or
npm install @openmaic/renderer
```

Required peers:

- `react >= 18`
- `react-dom >= 18`
- `motion >= 11`
- `tailwindcss >= 4` — **the package emits Tailwind 4 arbitrary-value classes, consumers must use Tailwind 4**

Optional peers (install only if your slides use the corresponding element type):

- `echarts >= 5.5` — for chart elements (uses endpoint label alignment for compact charts)
- `shiki >= 1` — for code elements

## Quickstart

```tsx
import { SlideCanvas, type Slide } from '@openmaic/renderer';

const slide: Slide = {
  id: 'demo-1',
  viewportSize: 1000,
  viewportRatio: 0.5625,
  theme: {
    backgroundColor: '#ffffff',
    themeColors: ['#5b8def'],
    fontColor: '#222222',
    fontName: 'sans-serif',
  },
  elements: [
    {
      type: 'text',
      id: 't1',
      left: 100,
      top: 80,
      width: 800,
      height: 60,
      rotate: 0,
      content: '<p>Hello, Slide</p>',
      defaultFontName: 'sans-serif',
      defaultColor: '#222',
    },
  ],
  background: { type: 'solid', color: '#ffffff' },
};

export default function Demo() {
  return (
    <div style={{ width: 800, height: 450 }}>
      <SlideCanvas slide={slide} />
    </div>
  );
}
```

The canvas auto-fits its parent container. The parent must have a defined `width × height`.

## API

### Read-only classroom text measurement

Call `await measureClassroomText(slide, new Set(ids), signal)` in the browser with
a sanitized slide and an optional `AbortSignal`. Load the same styles, fonts and
KaTeX assets used for playback. The function renders a temporary 1× copy and
does not edit the slide or decide which dimensions may change.

The returned map contains stable results for horizontal text and shape labels.
`naturalHeight` rounds up to whole logical pixels and includes the classroom
padding for text boxes. For shapes it measures the label alone. `left`, `top`,
`right` and `bottom` are nonnegative distances beyond the original frame in
local coordinates before outer rotation. A missing entry means unknown. This
includes unsupported elements, missing browser APIs, font load failure,
cancellation and the 500 ms timeout. An element with outside list markers
also returns no entry because the browser does not expose the marker bounds.
Other elements in the batch can still be measured. A fallback font can produce a valid
measurement for the current environment.

Use `measureClassroomTextMetrics(slide, ids, signal)` to also receive
`{ naturalHeight }` for stable horizontal text with outside list markers.
Only results with `'left' in result` include all four overflow distances.
Missing distances are unknown. The same font, stability and cleanup checks apply.

### `<SlideCanvas slide effects? renderImage? renderVideo? onElementClick? scale? background? />`

The main read-only entry. Reads slide data and rendering options from props.

```ts
interface SlideCanvasProps {
  slide?: Slide;                       // required unless via <SlideRendererProvider>
  scale?: number;                      // omit = auto-fit container
  canvasPercentage?: number;           // percent of the parent used by auto-fit
  onScaleChange?: (scale) => void;     // computed auto-fit scale
  background?: SlideBackground;        // overrides slide.background
  effects?: SlideEffects;              // laser / spotlight / highlight / zoom, all default off
  renderImage?: (el, src, defaultContent) => ReactNode;
  renderVideo?: (el) => ReactNode;
  videoInteractive?: boolean;           // defaults true; set false to disable video pointer interaction
  mathPriority?: 'normal' | 'background'; // defaults normal; use background for thumbnails
  onElementClick?: (el, event) => void;
  onLinkClick?: (link) => void; // { type: 'slide' | 'web', target }; links do nothing without it
  elementIdPrefix?: string;
  className?: string;
  style?: CSSProperties;
}
```

Inline formulas share a 256,000-character markup budget so oversized slides can
yield between batches while dense ordinary slides still fit before paint.
A short formula following heavy content in the same frame may also be deferred.
Use `mathPriority="background"` for thumbnails: newly mounted or changed content
shares a copy of the frame's remaining allowance after foreground layout effects,
before paint. This leaves foreground capacity available if the user switches slides
after thumbnails mount in the same frame; that frame may use both allowances.
Remaining formulas stay hidden until rendered in idle time after foreground
canvases; unrelated parent rerenders do not advance that queued work. Formulas
that cannot be typeset still appear as text. Snapshot APIs still finish all
formulas synchronously within the existing per-prose-root hard caps.

### Play-time effects

All effects are off by default. Pass any combination via `effects`:

```tsx
<SlideCanvas
  slide={slide}
  effects={{
    laser:     { elementId: 't1', color: '#ff3b30' },
    spotlight: { elementId: 't1' },
    highlight: { elementId: 't1', color: '#ff6b6b', animated: true },
    zoom:      { elementId: 't1', scale: 1.5 },
  }}
/>
```

### Media injection slots

The package's `BaseImageElement` and `BaseVideoElement` render plain `<img>` / `<video>` and know nothing about your media pipeline. Inject business behaviour via the `renderImage` / `renderVideo` slots:

```tsx
<SlideCanvas
  slide={slide}
  renderImage={(el, src, defaultContent) => (
    src.startsWith('placeholder:')
      ? <MyPlaceholder taskId={src} />
      : defaultContent
  )}
/>
```

`defaultContent` is the renderer-prepared image, including clipping, filters,
soft edges, and `colorMask`. The slot return value is authoritative: return
`null` to intentionally hide the image.

### `<SlideRendererProvider>` + `useSlideContext()`

Optional high-order pattern when sibling overlays need the same slide data:

```tsx
import { SlideRendererProvider, SlideCanvas, useSlideContext } from '@openmaic/renderer';

function MyAnnotationLayer() {
  const { slide } = useSlideContext();
  return <div>Annotations for {slide.id}</div>;
}

<SlideRendererProvider slide={slide} scale={0.9}>
  <SlideCanvas /> {/* reads slide/scale from context */}
  <MyAnnotationLayer />
</SlideRendererProvider>
```

### Granular components — `@openmaic/renderer/elements`

If you want to compose your own layout instead of using `SlideCanvas`, the 9 base elements are exported individually:

```ts
import {
  BaseTextElement, BaseShapeElement, BaseImageElement,
  BaseLineElement, BaseChartElement, BaseLatexElement,
  BaseTableElement, BaseVideoElement, BaseCodeElement,
  ElementOutline,
} from '@openmaic/renderer/elements';
```

Each accepts `{ elementInfo: PPTXxxElement }`. Image/Video also take a render slot.

### Types — `@openmaic/renderer/types`

```ts
import type {
  Slide, PPTElement, SlideBackground, SlideTheme,
  PPTTextElement, PPTShapeElement, PPTImageElement,
  PPTLineElement, PPTChartElement, PPTLatexElement,
  PPTTableElement, PPTVideoElement, PPTCodeElement,
  ImageElementClip, ImageElementFilters,
  Gradient, GradientType, PPTElementOutline, PPTElementShadow,
  SlideEffects, LaserEffectOptions, SpotlightEffectOptions,
  HighlightEffectOptions, ZoomEffectOptions,
} from '@openmaic/renderer/types';
```

## Tailwind 4 setup

Ensure your `tailwind.config.{ts,js}` includes the package source:

```js
export default {
  content: [
    './src/**/*.{ts,tsx}',
    './node_modules/@openmaic/renderer/dist/**/*.{js,cjs}',
  ],
};
```

## Fonts (optional, CDN-hosted)

Slides imported from PowerPoint often reference Chinese faces that aren't
installed on the viewer's machine. The package ships a `fonts.css` with
`@font-face` rules for a small whitelist of self-hosted CJK faces — import it
once at your app shell to make those faces available:

```ts
import '@openmaic/renderer/fonts.css';
```

Slides whose fonts were picked in `@openmaic/editor`'s default picker name the
Google Fonts versions of those typefaces (`Noto Sans SC`, `Noto Serif SC`,
`LXGW WenKai`, `ZCOOL KuaiLe`). To render them, also import the opt-in alias
sheet, which maps those names onto the same files:

```ts
import '@openmaic/renderer/picker-fonts.css';
```

It claims the four names for the whole page with no `unicode-range`: any text
set in one of them renders with, and downloads, the whole self-hosted file
(SourceHanSans is about 7.5 MB, SourceHanSerif about 10 MB). Leave it out if
your page loads its own faces under these names.

> **Runtime dependency — read this.** The `@font-face` `src` URLs point at an
> external font host (`https://file.maic.chat/fonts/<name>.woff2`); the woff2
> files are **not** bundled in the package. So this is a hard runtime dependency:
> the host must be **reachable and CORS-enabled** from the consumer's app, or the
> browser will **silently fall back to system fonts** (no error, just different
> glyphs/metrics). If you need a different origin (self-hosting, air-gapped, a
> private CDN), change `FONT_CDN_BASE_URL` in `fonts.config.mjs` and regenerate
> with `pnpm run genfonts`.
>
> The import is **optional** — slides render fine without it, using whatever
> fonts the system provides. See [FONTS.md](./FONTS.md) for the face list and
> their licenses.

## Companion package

[`@openmaic/importer`](../importer) converts `.pptx` files to the same `Slide[]` shape, so you can do `.pptx → @openmaic/renderer` end-to-end.

## See also

- [DESIGN.md](./DESIGN.md) — package design decisions and scope
- v2 will add editing (`<SlideEditor editable onChange />`); the read-only `<SlideCanvas>` API will remain stable

## License

MIT

## Geometry without rendering

Import `getElementRange` and `getLineElementPath` from `@openmaic/renderer/geometry`
to reuse the renderer's geometry in Node or server-side document operations without
loading React components. Line ranges include endpoint minima and active control
points; curves use a conservative control hull.

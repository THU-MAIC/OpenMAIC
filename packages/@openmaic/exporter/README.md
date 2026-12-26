# @openmaic/exporter

Export OpenMAIC slide DSL to PowerPoint and portable classroom snapshots to
HTML or ZIP. The package runs in modern browsers and Node.js 22.19 or later.

```sh
npm install @openmaic/exporter
```

## PowerPoint

```ts
import { exportPptx } from '@openmaic/exporter/pptx';

const pptx = await exportPptx(slides, {
  speakerNotes: ['Welcome to the lesson.'],
  fetchAsset: async (ref) => assetsByReference.get(ref) ?? null,
});
```

`slides` contains `Slide` objects from `@openmaic/dsl`. The first slide supplies
the default viewport. The result is a `Blob`. Inline assets can be embedded
directly. Supply `fetchAsset` to embed bytes for external or storage-backed
references. A browser host can optionally provide a video poster capture
callback. In Node, supply `rasterizeSvg` to draw the PNG that goes next to each
SVG for viewers that cannot show SVG.

## Portable classrooms

```ts
import { createClassroomManifest, exportClassroomZip } from '@openmaic/exporter/zip';

const manifest = await createClassroomManifest(stage, scenes, {
  appVersion: '1.0.0',
  mediaIndex,
  audioIdToPath,
});

const archive = await exportClassroomZip(manifest, filesByArchivePath);
```

For a standalone player page, pass a manifest prepared for offline playback
with sanitized rich text, together with the compatible precompiled player
script, CSS and translated strings, to `exportStandaloneHtml` in
`@openmaic/exporter/html`. The same entry exposes `buildStandaloneZip` for a
player page with linked local files and `inlineHtmlAssets` for embedding
interactive assets using a caller-supplied fetcher.

## Package boundary

`@openmaic/dsl` defines the document contract. `@openmaic/importer` converts
PowerPoint to DSL, `@openmaic/renderer` draws it, and `@openmaic/exporter` writes
portable artifacts. Consumers supply storage, network policy and player
assets. The same entry points work in browsers and Node.

The package includes the OpenMAIC workspace builds of PptxGenJS (MIT) and
mathml2omml (LGPL-3.0-or-later). Their license notices are included under
`dist/vendor`, along with the mathml2omml source.

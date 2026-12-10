# Exporter design

The exporter consumes the OpenMAIC DSL and writes PowerPoint decks, portable
classroom archives and standalone player documents. It uses `@openmaic/dsl` for
the document model and shares the `@openmaic/geometry` package with the renderer.

| Entry | Input | Output |
| --- | --- | --- |
| `/pptx` | Slides, optional deck plan and asset resolver | Editable PowerPoint deck |
| `/zip` | Stage and scenes, or a portable manifest and resolved files | Classroom manifest or `.maic.zip` archive |
| `/html` | Interactive HTML with an asset fetcher, or a prepared manifest and player assets | Inlined HTML, single-file player, or player ZIP |

The application prepares snapshots through its document and media stores.
It keeps CORS proxies, project attachments, player asset URLs, rich-text
sanitization, localized UI, download actions, and browser video capture.
The exporter writes the supplied data without reading those stores or
selecting a network transport.

The PPTX writer and MathML converter use the workspace patches that preserve
editable formulas and PowerPoint geometry. The build places these libraries
inside the release tarball so npm consumers need only the declared dependencies.

/** The course as PowerPoint, and the resource pack: that file with the interactive pages. */
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import JSZip from 'jszip';
import { collectSpeechText, exportPptx } from '@openmaic/exporter/pptx';
import { toDataUri } from '@openmaic/exporter/html';
import { isSlideContent } from '@openmaic/dsl';
import sharp from 'sharp';

import { listInteractivePages, planPptxDeck } from '@/lib/export/pptx-scene-placeholders';
import { proxyFetch } from '@/lib/server/proxy-fetch';
import {
  getRenderServiceUrl,
  renderServiceOwnerHeaders,
  isRenderOwnerBoundResponse,
} from '@/lib/server/render-service';
import { createLogger } from '@/lib/logger';
import { IMPORT_PACKAGE_MAX_BYTES } from '@/runtime/contract/schema/imports';

import { nothing, tooLarge } from './errors';
import { courseFiles, fileParts, inlineFile } from './files';
import { interactivePages } from './interactive';
import type { ExportContext, ExportFile } from './runner';
import { StoredZipWriter } from './stored-zip';
import { exportTexts } from './texts';

const log = createLogger('CourseExport');

// The writer decodes SVGs together to make their PNG previews. At 24 MiB
// this took about 0.8 seconds on the event loop, at 48 MiB over a second.
const MAX_SVG_BYTES = 24 * 1024 * 1024;
const TOKEN_BYTES = 36; // ASCII UUID

type Parts = () => AsyncIterable<Uint8Array>;

// The writer supplies paths, relationships and types. Match the payload itself
// because pictures, backgrounds and clips have different names.
async function* fillMedia(
  template: Blob,
  media: Map<string, Parts>,
  date: Date,
  signal: AbortSignal,
) {
  const source = await JSZip.loadAsync(await template.arrayBuffer());
  const zip = new StoredZipWriter(IMPORT_PACKAGE_MAX_BYTES, date);
  for (const entry of Object.values(source.files)) {
    signal.throwIfAborted();
    const data = await entry.async('uint8array');
    const file = data.length === TOKEN_BYTES ? media.get(Buffer.from(data).toString()) : undefined;
    if (file) yield* zip.stream(entry.name, file);
    else yield* zip.file(entry.name, data);
  }
  yield* zip.end();
}

/** The longest side of the picture that stands in for an SVG: icons are often 24 pixels wide. */
const SVG_PREVIEW = { min: 600, max: 2048 };

/** Courses bring their own SVG: sharp loads nothing it refers to, and the drawing has a limit. */
async function drawSvg(svg: Uint8Array): Promise<Uint8Array> {
  const { width, height } = await sharp(svg).metadata();
  const side = Math.min(Math.max(width, height, SVG_PREVIEW.min), SVG_PREVIEW.max);
  return sharp(svg).resize(side, side, { fit: 'inside' }).timeout({ seconds: 10 }).png().toBuffer();
}

/** The slides as a PowerPoint file, or null when the deck has none. */
async function presentation(
  { source: { scenes }, options, signal, progress }: ExportContext,
  course: Awaited<ReturnType<typeof courseFiles>>,
  missing: Set<string>,
  { inPack }: { inPack: boolean },
): Promise<Parts | null> {
  const { t } = await exportTexts(options.language);
  const deck = planPptxDeck(scenes, t, {
    // The pages are next to the file only in the pack.
    linkInteractivePages: inPack,
    classroomUrl: options.classroomUrl,
    includePlaceholders: options.placeholders !== false,
  });
  if (deck.length === 0) return null;
  const slideScenes = scenes.filter(({ content }) => isSlideContent(content));
  const slides = slideScenes.flatMap(({ content }) =>
    isSlideContent(content) ? [content.canvas] : [],
  );
  const asked = slides.reduce((sum, { elements }) => sum + elements.length, 0);
  let done = 0;
  let svgBytes = 0;
  const media = new Map<string, Parts>();
  const template = await exportPptx(slides, {
    deck,
    speakerNotes: slideScenes.map((scene) => collectSpeechText(scene)),
    async resolveMedia({ ref, kind }) {
      signal.throwIfAborted();
      await progress((0.9 * (done += 1)) / Math.max(asked, done));
      if (!ref) return ref;
      const inline = /^data:[^,]+;base64,/i.exec(ref);
      const file = inline ? inlineFile(ref, inline[0]) : await course.find(ref);
      if (!file) {
        missing.add(ref);
        return undefined;
      }
      // Only SVG pictures need their real bytes before the ZIP is written.
      // Video covers are copied as supplied, without generating a preview.
      if (kind !== 'poster' && /^image\/svg\+xml(?:;|$)/i.test(file.mime)) {
        svgBytes += file.bytes;
        if (svgBytes > MAX_SVG_BYTES) throw tooLarge('The slides have too much SVG data');
        return inline ? ref : toDataUri(await file.read(), file.mime);
      }
      const token = randomUUID();
      media.set(token, () => fileParts(file, signal));
      const fallback = kind === 'video' || kind === 'audio' ? '' : 'image/png';
      return toDataUri(Buffer.from(token), file.mime || fallback);
    },
    rasterizeSvg: drawSvg,
    async captureVideoPoster(src) {
      const target = getRenderServiceUrl();
      if (!target || !/^data:video\/[^,]+;base64,/i.test(src)) return undefined;
      const open = media.get(Buffer.from(src.slice(src.indexOf(',') + 1), 'base64').toString());
      if (!open) return undefined;
      const id = randomUUID();
      const response = await proxyFetch(`${target}/owner-bound/poster`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          ...renderServiceOwnerHeaders(id),
          'x-openmaic-client': id,
          'content-type': 'application/octet-stream',
        },
        body: Readable.toWeb(Readable.from(open(), { objectMode: false })) as ReadableStream,
        duplex: 'half',
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      } as RequestInit);
      if (
        !response.ok ||
        !isRenderOwnerBoundResponse(response) ||
        response.headers.get('content-type') !== 'image/png'
      ) {
        await response.body?.cancel();
        return undefined;
      }
      return toDataUri(new Uint8Array(await response.arrayBuffer()), 'image/png');
    },
    onWarning: (message, error) => log.warn(message, error),
  });
  // The two passes over a nested deck must produce identical ZIP headers.
  const date = new Date();
  return () => fillMedia(template, media, date, signal);
}

export async function* powerPoint(context: ExportContext): ExportFile {
  const course = await courseFiles(context);
  const missing = new Set<string>();
  try {
    const file = await presentation(context, course, missing, { inPack: false });
    if (!file) throw nothing('The course has no slides');
    yield* file();
    return { notices: { missingMedia: missing.size, unavailableHosts: [] } };
  } finally {
    course.close();
  }
}

export async function* resourcePack(context: ExportContext): ExportFile {
  const { ownerId, source, name, signal } = context;
  const course = await courseFiles(context);
  const pages = interactivePages(ownerId, signal);
  const missing = new Set<string>();
  const zip = new StoredZipWriter(IMPORT_PACKAGE_MAX_BYTES);
  try {
    const interactive = listInteractivePages(source.scenes);
    for (const { path, html } of interactive) {
      yield* zip.file(path, Buffer.from(await pages.inline(html)));
    }
    const file = await presentation(context, course, missing, { inPack: true });
    if (!file && interactive.length === 0) throw nothing('The course has no slides');
    if (file) {
      yield* zip.stream(name.replace(/\.zip$/, '.pptx'), file);
    }
    yield* zip.end();
    return {
      notices: { missingMedia: missing.size, unavailableHosts: [...pages.unavailableHosts].sort() },
    };
  } finally {
    course.close();
    pages.close();
  }
}

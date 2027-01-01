/**
 * The course as one HTML file that plays without a network, or, when that file
 * would be too large to open, as a ZIP of the page and its media.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { isConcreteMediaAddress } from '@openmaic/dsl';
import {
  assembleStandaloneHtmlParts,
  linkedMediaSrc,
  serializeJsonForHtmlScript,
  STANDALONE_HTML_MAX_BYTES,
  STANDALONE_PLAYER_ASSETS,
  STANDALONE_PLAYER_STRING_KEYS,
  STANDALONE_ZIP_IMAGE_DIR,
  STANDALONE_ZIP_PAGE_NAME,
  STANDALONE_ZIP_README_NAME,
  standaloneZipReadme,
  type StandalonePage,
  type StandalonePlayerStrings,
} from '@openmaic/exporter/html';

import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import {
  collectInlineImageSources,
  collectStandaloneMediaReferences,
  prepareStandaloneManifest,
  type StandaloneMediaResolution,
} from '@/lib/export/standalone-html/prepare-manifest';
import { sniffAudioContainer } from '@/lib/media/sniff-audio-container';
import { renderQuizMathText } from '@/lib/quiz/math-text';
import { canonicalArchiveMedia } from '@/lib/video-export/archive-media';
import { IMPORT_PACKAGE_MAX_BYTES } from '@/runtime/contract/schema/imports';

import { nothing, tooLarge } from './errors';
import { courseFiles, type CourseFile, type CourseFiles } from './files';
import { interactivePages } from './interactive';
import type { ExportContext, ExportFile } from './runner';
import { courseSnapshot, type CourseSnapshot } from './snapshot';
import { StoredZipWriter } from './stored-zip';
import { exportTexts } from './texts';

const IMAGE_EXTENSION: Record<string, string> = {
  'image/avif': 'avif',
  'image/gif': 'gif',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/svg+xml': 'svg',
  'image/webp': 'webp',
};
const VIDEO_EXTENSION: Record<string, string> = {
  'video/ogg': 'ogv',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
};

/** A multiple of 3 bytes, so that the pieces of a file join to one valid text. */
const BASE64_CHUNK = 3 * 1024 * 1024;

async function base64(file: CourseFile): Promise<string[]> {
  const bytes = Buffer.from(await file.read());
  const pieces: string[] = [];
  for (let at = 0; at < bytes.length; at += BASE64_CHUNK) {
    pieces.push(bytes.toString('base64', at, at + BASE64_CHUNK));
  }
  return pieces;
}

const dataUri = async (file: CourseFile) =>
  `data:${file.mime || 'application/octet-stream'};base64,${(await base64(file)).join('')}`;

/** What `dataUri` makes of a file, in bytes. */
const dataUriBytes = ({ mime, bytes }: CourseFile) =>
  `data:${mime || 'application/octet-stream'};base64,`.length + Math.ceil(bytes / 3) * 4;

/** The files the slides show and play. */
interface PageMedia {
  images: Map<string, CourseFile>;
  /** Images on points of a chart, which cannot be a file next to the page. */
  chartImages: Set<string>;
  /** Present when the page plays: its media by the path the page knows it by. */
  playback?: { files: Map<string, CourseFile>; audio: Set<string>; clips: Map<string, string> };
}

async function pageMedia(
  { manifest, files }: CourseSnapshot,
  course: CourseFiles,
  playback: boolean,
): Promise<PageMedia> {
  const images: PageMedia['images'] = new Map();
  const chartImages: PageMedia['chartImages'] = new Set();
  const played = new Map(files);
  const clips = new Map<string, string>();
  const audio = new Set<string>();
  for (const [at, entry] of Object.entries(manifest.mediaIndex)) {
    if (entry.missing) continue;
    if (entry.type === 'audio') audio.add(at);
    else if (!files.get(at)?.mime.startsWith('video/')) continue;
    if (entry.sourceRef) clips.set(entry.sourceRef, at);
  }
  let linked = 0;
  for (const { ref, role } of collectStandaloneMediaReferences(manifest)) {
    if (role === 'audio' || role === 'video') {
      // Stored clips already have a path. Only direct addresses still need bytes.
      if (!playback || clips.has(ref) || !isConcreteMediaAddress(ref)) continue;
      const file = await course.find(ref);
      if (!file) continue;
      let mime = file.mime;
      let extension: string;
      if (role === 'audio') {
        if (!mime.startsWith('audio/')) {
          const detected = sniffAudioContainer(await file.read());
          if (!detected) continue;
          mime = canonicalArchiveMedia('audio', { extension: detected }).mimeType;
        }
        extension = canonicalArchiveMedia('audio', { mimeType: mime }).extension;
      } else {
        if (!mime.startsWith('video/')) continue;
        extension = VIDEO_EXTENSION[mime] ?? 'mp4';
      }
      const key = `media/linked-${(linked += 1)}.${extension}`;
      played.set(key, { ...file, mime });
      clips.set(ref, key);
      continue;
    }
    const file = await course.find(ref);
    if (!file || (isConcreteMediaAddress(ref) && !file.mime.startsWith('image/'))) continue;
    images.set(ref, file);
    if (role === 'chart-image') chartImages.add(ref);
  }
  if (!playback) return { images, chartImages };
  return { images, chartImages, playback: { files: played, audio, clips } };
}

async function mapValues<K, V, R>(
  map: ReadonlyMap<K, V>,
  change: (value: V) => Promise<R>,
): Promise<Map<K, R>> {
  const changed = new Map<K, R>();
  for (const [key, value] of map) changed.set(key, await change(value));
  return changed;
}

/** The images in the page itself. */
async function embeddedImages({ images, playback }: PageMedia): Promise<StandaloneMediaResolution> {
  return { dataUris: await mapValues(images, dataUri), ...(playback ? { playback } : {}) };
}

interface LinkedImages {
  resolution: StandaloneMediaResolution;
  files: Map<string, CourseFile>;
}

/** The images as files next to the page, with those the course holds inline. */
async function linkedImages(
  { images, chartImages, playback }: PageMedia,
  manifest: ClassroomManifest,
  inlineToo: boolean,
): Promise<LinkedImages> {
  const files: LinkedImages['files'] = new Map();
  const paths = new Map<CourseFile, string>();
  const link = (file: CourseFile) => {
    let at = paths.get(file);
    if (!at) {
      const extension = IMAGE_EXTENSION[file.mime.split(';')[0]!.trim().toLowerCase()] ?? 'bin';
      at = `${STANDALONE_ZIP_IMAGE_DIR}/image-${files.size + 1}.${extension}`;
      paths.set(file, at);
      files.set(at, file);
    }
    return at;
  };
  // An image only a chart uses needs no file.
  const shown = new Set(
    collectStandaloneMediaReferences(manifest)
      .filter(({ role }) => role !== 'chart-image')
      .map(({ ref }) => ref),
  );
  const dataUris = new Map<string, string>();
  for (const [ref, file] of images) if (shown.has(ref)) dataUris.set(ref, link(file));
  for (const uri of inlineToo ? collectInlineImageSources(manifest) : []) {
    const file = await inlineImage(uri);
    if (file) dataUris.set(uri, link(file));
  }
  const inCharts = new Map([...images].filter(([ref]) => chartImages.has(ref)));
  const resolution = {
    dataUris,
    chartImages: await mapValues(inCharts, dataUri),
    ...(playback ? { playback } : {}),
  };
  return { resolution, files };
}

/** An image the course holds as `data:`, or null for one no file name can give a type. */
async function inlineImage(uri: string): Promise<CourseFile | null> {
  const mime = /^\s*data:([^;,]*)/i.exec(uri)?.[1]?.trim().toLowerCase() ?? '';
  if (!IMAGE_EXTENSION[mime]) return null;
  try {
    const bytes = new Uint8Array(await (await fetch(uri.trim())).arrayBuffer());
    return { bytes: bytes.byteLength, mime, read: async () => bytes };
  } catch {
    return null;
  }
}

/** The player with its styles: about this much more than the course. */
const PLAYER_BYTES = 1024 * 1024;

/** The size of the single file, from `manifest` with its images as files. */
function singleFileBytes(
  manifest: ClassroomManifest,
  played: readonly CourseFile[],
  images: LinkedImages['files'],
): number {
  const text = serializeJsonForHtmlScript(manifest);
  let total = Buffer.byteLength(text) + PLAYER_BYTES;
  for (const { bytes } of played) total += Math.ceil(bytes / 3) * 4;
  // Each place that names an image would hold all of it.
  for (const [, at] of text.matchAll(
    new RegExp(`"(${STANDALONE_ZIP_IMAGE_DIR}/image-\\d+\\.[a-z0-9]+)"`, 'g'),
  )) {
    const file = images.get(at!);
    if (file) total += dataUriBytes(file) - at!.length;
  }
  return total;
}

/** The fonts of formulas are large: only a course with one gets them. */
function needsMathFonts({ scenes }: ClassroomManifest): boolean {
  const math = (text: string | undefined) =>
    !!text && renderQuizMathText(text).some(({ type }) => type === 'math');
  return scenes.some(({ content }) => {
    if (content.type === 'slide') {
      const canvas = JSON.stringify(content.canvas);
      return canvas.includes('katex') || canvas.includes('data-inline-math');
    }
    if (content.type !== 'quiz') return false;
    return (content.questions ?? []).some(
      ({ question, analysis, answer, options }) =>
        math(question) ||
        math(analysis) ||
        (answer ?? []).some(math) ||
        (options ?? []).some(({ label }) => math(label)),
    );
  });
}

const needsCharts = ({ scenes }: ClassroomManifest) =>
  scenes.some(
    ({ content }) =>
      content.type === 'slide' &&
      (content.canvas.elements ?? []).some(({ type }) => type === 'chart'),
  );

/** A file of the player, which the build of the app puts into `public/`. */
const playerFile = (file: string) => readFile(path.join(process.cwd(), 'public', file), 'utf8');

async function pageOf(
  manifest: ClassroomManifest,
  { language, classroomUrl }: ExportContext['options'],
): Promise<StandalonePage> {
  const { locale, t } = await exportTexts(language);
  const strings = Object.fromEntries(
    STANDALONE_PLAYER_STRING_KEYS.map((key) => [key, t(`export.htmlPlayer.${key}`)]),
  ) as StandalonePlayerStrings;
  return {
    manifest,
    config: { strings, ...(classroomUrl ? { classroomUrl } : {}) },
    playerScript: await playerFile(STANDALONE_PLAYER_ASSETS.script),
    playerStyle: await playerFile(STANDALONE_PLAYER_ASSETS.style),
    extraStyles: needsMathFonts(manifest)
      ? [await playerFile(STANDALONE_PLAYER_ASSETS.mathFonts)]
      : [],
    extraScripts: needsCharts(manifest) ? [await playerFile(STANDALONE_PLAYER_ASSETS.charts)] : [],
    lang: locale,
  };
}

const sizeOf = (parts: readonly string[]) =>
  parts.reduce((sum, part) => sum + Buffer.byteLength(part), 0);

export async function* offlinePage(context: ExportContext): ExportFile {
  const { ownerId, source, name, options, signal, progress } = context;
  if (source.scenes.length === 0) throw nothing('The course has no pages');
  const playback = options.narration === true;
  const course = await courseFiles(context);
  const pages = interactivePages(ownerId, signal);
  try {
    const snapshot = await courseSnapshot(context, course, pages, {
      playback,
    });
    const media = await pageMedia(snapshot, course, playback);
    // With the images as files first: it says how large the single file would be.
    let images = await linkedImages(media, snapshot.manifest, false);
    let prepared = prepareStandaloneManifest(
      snapshot.manifest,
      images.resolution,
      snapshot.fencedInteractive,
    );
    const played = prepared.playbackMedia.flatMap((key) => {
      const file = media.playback?.files.get(key);
      return file ? [{ key, file }] : [];
    });
    const mimeOf = (key: string) =>
      snapshot.manifest.mediaIndex[key]?.mimeType ||
      media.playback?.files.get(key)?.mime ||
      'application/octet-stream';
    const total = played.reduce((sum, { file }) => sum + file.bytes, 0);
    let done = 0;
    const wrote = async (file: CourseFile) => {
      done += file.bytes;
      await progress(done / total);
    };
    const ended = (unresolved: readonly string[]) => ({
      missingMedia: new Set([...snapshot.missing, ...unresolved]).size,
      unavailableHosts: [...pages.unavailableHosts].sort(),
    });

    const files = played.map(({ file }) => file);
    if (singleFileBytes(prepared.manifest, files, images.files) <= STANDALONE_HTML_MAX_BYTES) {
      const single = prepareStandaloneManifest(
        snapshot.manifest,
        await embeddedImages(media),
        snapshot.fencedInteractive,
      );
      const embeddedMedia = [];
      for (const { key, file } of played) {
        embeddedMedia.push({ key, mimeType: mimeOf(key), base64: await base64(file) });
        await wrote(file);
      }
      const page = await pageOf(single.manifest, options);
      const parts = assembleStandaloneHtmlParts({ ...page, embeddedMedia });
      // The first size was an estimate; this one is exact.
      if (sizeOf(parts) <= STANDALONE_HTML_MAX_BYTES) {
        for (const part of parts) yield Buffer.from(part);
        return { notices: ended(single.unresolved) };
      }
    }

    images = await linkedImages(media, snapshot.manifest, true);
    prepared = prepareStandaloneManifest(
      snapshot.manifest,
      images.resolution,
      snapshot.fencedInteractive,
    );
    const parts = assembleStandaloneHtmlParts({
      ...(await pageOf(prepared.manifest, options)),
      linkedFiles: true,
      linkedMedia: played.map(({ key }) => ({
        key,
        mimeType: mimeOf(key),
        src: linkedMediaSrc(key),
      })),
    });
    // The media of interactive pages stays in the page.
    if (sizeOf(parts) > STANDALONE_HTML_MAX_BYTES) throw tooLarge('The page is too large');
    const { t } = await exportTexts(options.language);
    const zip = new StoredZipWriter(IMPORT_PACKAGE_MAX_BYTES);
    yield* zip.file(
      STANDALONE_ZIP_PAGE_NAME,
      Buffer.concat(parts.map((part) => Buffer.from(part))),
    );
    yield* zip.file(
      STANDALONE_ZIP_README_NAME,
      Buffer.from(standaloneZipReadme(t('export.htmlZipReadme'))),
    );
    for (const [at, file] of images.files) yield* zip.file(at, await file.read());
    done = 0;
    for (const { key, file } of played) {
      yield* zip.file(key, await file.read());
      await wrote(file);
    }
    yield* zip.end();
    return { name: name.replace(/\.html$/, '.zip'), notices: ended(prepared.unresolved) };
  } finally {
    course.close();
    pages.close();
  }
}

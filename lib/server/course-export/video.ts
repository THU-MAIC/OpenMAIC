import { enumerateAssetManifest } from '@openmaic/dsl';
import type { LegacySpeechAction } from '@/lib/types/action';
import { narrationSeconds } from './narration-duration';
import { matchLocale } from '@/lib/i18n/resolve-locale';
import { createLogger } from '@/lib/logger';
import { readMp4VideoMetadata } from '@/lib/media/mp4-metadata';
import { readWebmMetadata } from '@/lib/media/webm-metadata';
import {
  compileVideoTimeline,
  estimateQuizLayout,
  prepareQuizQuestionList,
  toSrt,
  toVtt,
} from '@/lib/video-export';
import { VIDEO_SOURCE_VERSION } from '@/lib/video-export/source-version';
import { VIDEO_RESOLUTIONS } from '@/lib/video-export-app/export-options';
import { prepareInteractiveHtmlScenes } from '@/lib/video-export-app/prepare-interactive-html';
import { skippedVideos } from '@/lib/video-export-app/skipped-videos';
import { slideFontFiles } from '@/lib/video-export-app/slide-fonts';
import { slideFillImages } from '@/lib/media/slide-media-slots';
import { sourceDeps, type VideoSource } from '@/lib/video-export-app/source';
import { IMPORT_PACKAGE_MAX_BYTES } from '@/runtime/contract/schema/imports';
import { courseFiles, fileParts, inlineFile, type CourseFile } from './files';
import { interactivePages } from './interactive';
import { nothing } from './errors';
import type { ExportContext, ExportFile } from './runner';
import { StoredZipWriter } from './stored-zip';

const log = createLogger('VideoExport');

/** The length of a clip from its header, as the browser would find it. */
export function probeVideo(bytes: Buffer): number | null | 'unplayable' {
  const clip = readWebmMetadata(bytes) ?? readMp4VideoMetadata(bytes);
  if (!clip) return 'unplayable';
  return clip.duration ? Math.round(clip.duration * 1000) : null;
}

async function prepare(context: ExportContext, course: Awaited<ReturnType<typeof courseFiles>>) {
  const {
    source: { stage, scenes },
    options,
    signal,
  } = context;
  if (!scenes.length) throw nothing('No scenes to export');
  const { format } = options;
  if (
    format !== 'video' &&
    format !== 'video-project' &&
    format !== 'subtitles-srt' &&
    format !== 'subtitles-vtt'
  )
    throw new Error('Expected a video export');
  if (
    format.startsWith('subtitles-') &&
    !scenes.some(({ actions }) =>
      actions?.some((action) => action.type === 'speech' && action.text.trim()),
    )
  )
    throw nothing('The course has no narration');
  const source: VideoSource = {
    version: VIDEO_SOURCE_VERSION,
    stage,
    scenes,
    format,
    language: matchLocale(options.language) ?? 'en-US',
    resolution: options.resolution ?? '1080p',
    fps: options.fps ?? 30,
    quality: options.quality ?? 'standard',
    burnInSubtitles: options.burnInSubtitles ?? false,
    cta: process.env.NEXT_PUBLIC_VIDEO_EXPORT_CTA_DESTINATION,
    media: Object.create(null),
    interactive: Object.create(null),
  };
  const files = new Map<string, CourseFile>();
  const missing = new Set<string>();
  const refs = new Map<string, string>();
  for (const { ref, kind } of enumerateAssetManifest({ stage, scenes }).entries) {
    if (
      kind !== 'pbl-project' &&
      (!format.startsWith('subtitles-') || kind === 'audio' || kind === 'video')
    )
      refs.set(ref, kind);
  }
  if (!format.startsWith('subtitles-')) {
    for (const { content } of scenes) {
      if (content.type !== 'slide') continue;
      for (const { ref } of slideFillImages(content.canvas)) {
        if (ref && !ref.startsWith('data:')) refs.set(ref, 'image');
      }
    }
  }
  async function add(ref: string, kind: string) {
    signal.throwIfAborted();
    if (source.media[ref]) return;
    const inline = /^data:[^,]+;base64,/i.exec(ref);
    const file = inline ? inlineFile(ref, inline[0]) : await course.find(ref);
    if (!file) {
      // A video is counted among the skipped ones, once its slide is known to play it.
      if (kind !== 'video') missing.add(ref);
      return;
    }
    const path = `media/${files.size}`;
    files.set(path, file);
    source.media[ref] = { path, mime: file.mime, kind };
  }
  for (const [ref, kind] of refs) await add(ref, kind);
  for (const scene of scenes) {
    for (const action of scene.actions ?? []) {
      if (action.type !== 'speech' || (action.audioId && source.media[action.audioId])) continue;
      const { audioUrl } = action as LegacySpeechAction;
      if (!audioUrl) continue;
      await add(audioUrl, 'audio');
      if (action.audioId && source.media[audioUrl]) missing.delete(action.audioId);
    }
  }
  if (!format.startsWith('subtitles-')) {
    for (const url of slideFontFiles(scenes.filter(({ type }) => type === 'slide'))) {
      signal.throwIfAborted();
      const file = await course.find(url);
      if (!file) {
        // As in the classroom, text whose font does not load is shown in another one.
        log.warn(`The slide font ${url} could not be loaded`);
        continue;
      }
      const path = `media/${files.size}`;
      files.set(path, file);
      source.media[url] = { path, mime: 'font/woff2', kind: 'font' };
    }
  }
  return { source, files, missing };
}

/**
 * Align with the 1 GiB course package limit, reserving 4 KiB for multipart
 * framing under the render service upload limit.
 */
export const VIDEO_PACKAGE_MAX_BYTES = IMPORT_PACKAGE_MAX_BYTES - 4096;

export async function* videoPackage(context: ExportContext, openFiles = courseFiles): ExportFile {
  const course = await openFiles(context);
  const pages = interactivePages(context.ownerId, context.signal, true);
  try {
    const { source, files, missing } = await prepare(context, course);
    const prepared = await prepareInteractiveHtmlScenes(source.scenes, pages.video);
    source.scenes = source.scenes.map((scene) => {
      if (scene.type !== 'interactive') return scene;
      const meta = prepared.html(scene);
      if (meta) source.interactive[scene.id] = meta;
      return {
        ...scene,
        content: { ...scene.content, html: (meta && prepared.content(meta.id)) || '' },
      };
    });
    context.signal.throwIfAborted();
    const zip = new StoredZipWriter(VIDEO_PACKAGE_MAX_BYTES);
    yield* zip.file('source.json', Buffer.from(JSON.stringify(source)));
    for (const [path, file] of files) {
      context.signal.throwIfAborted();
      yield* zip.stream(path, () => fileParts(file, context.signal));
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

// WebM carries timing in its header. MP4 can put its movie
// box after the video payload. Walk box boundaries while discarding that payload.
async function timingHeader(file: CourseFile, signal: AbortSignal) {
  const head = Buffer.alloc(Math.min(file.bytes, 1024 * 1024));
  let offset = 0;
  let next = 0;
  let header = Buffer.alloc(16);
  let movie: Buffer | undefined;
  for await (const part of fileParts(file, signal)) {
    signal.throwIfAborted();
    const end = offset + part.length;
    if (offset < head.length) head.set(part.subarray(0, head.length - offset), offset);
    if (head.length < 8 || head.readUInt32BE(0) === 0x1a45dfa3) {
      if (end >= head.length) break;
    } else {
      while (next < end) {
        const from = Math.max(next, offset);
        const dest = movie ?? header;
        dest.set(
          part.subarray(from - offset, Math.min(end, next + dest.length) - offset),
          from - next,
        );
        if (movie) {
          if (end >= next + movie.length) return movie;
          break;
        }
        if (end < next + 8) break;
        const short = header.readUInt32BE();
        if (short === 1 && end < next + 16) break;
        const size = short === 1 ? Number(header.readBigUInt64BE(8)) : short || file.bytes - next;
        if (size < (short === 1 ? 16 : 8) || size > file.bytes - next) return head;
        if (header.toString('latin1', 4, 8) === 'moov') {
          if (size > 8 * 1024 * 1024) return head;
          movie = Buffer.alloc(size);
          header.copy(movie);
          continue;
        }
        next += size;
        header = Buffer.alloc(16);
      }
    }
    offset = end;
  }
  return head;
}

export async function* subtitles(context: ExportContext): ExportFile {
  const course = await courseFiles(context);
  try {
    const { source, files, missing } = await prepare(context, course);
    const deps = await sourceDeps(
      source,
      async (path, type) => {
        context.signal.throwIfAborted();
        const file = files.get(path)!;
        return { file, size: file.bytes, type };
      },
      {
        async audioProbe({ file }) {
          const seconds = await narrationSeconds(file, context.signal);
          return seconds ? Math.round(seconds * 1000) : null;
        },
        async videoProbe({ file }) {
          return probeVideo(await timingHeader(file, context.signal));
        },
      },
    );
    const ir = compileVideoTimeline(source, {
      ...deps,
      quizLayout: {
        measureQuestionList: (scene) =>
          estimateQuizLayout(
            prepareQuizQuestionList(scene),
            VIDEO_RESOLUTIONS[source.resolution].height,
          ),
      },
    });
    const text = source.format === 'subtitles-srt' ? toSrt(ir.subtitles) : toVtt(ir.subtitles);
    yield Buffer.from(text);
    return {
      notices: {
        missingMedia: missing.size,
        skippedVideos: skippedVideos(ir),
        unavailableHosts: [],
      },
    };
  } finally {
    course.close();
  }
}

// The fonts of the classroom (app/layout.tsx), so text wraps the same here.
import '@fontsource-variable/inter';
import '@openmaic/renderer/fonts.css';
import '@/app/slide-fonts';
import { measureSlideElementGeometry } from '@openmaic/renderer/snapshot';
import { toSrt, toVtt } from '@/lib/video-export';
import { resolveVideoExportCta } from './cover-config';
import { compileStage } from './compile-project';
import { skippedVideos } from './skipped-videos';
import { sourceDeps, type VideoSource } from './source';

/** Point the faces that are not bundled at the package; drop those it does not carry. */
function pointSlideFonts(media: VideoSource['media'], blobs: Map<string, Blob>) {
  for (const sheet of document.styleSheets) {
    for (let i = sheet.cssRules.length - 1; i >= 0; i--) {
      const { cssText } = sheet.cssRules[i]!;
      const url = /^@font-face[^]*url\("(https:[^"]+)"\)/.exec(cssText)?.[1];
      if (!url || url.startsWith(location.origin)) continue;
      sheet.deleteRule(i);
      const file = blobs.get(media[url]?.path);
      if (file) sheet.insertRule(cssText.replace(url, URL.createObjectURL(file)), i);
    }
  }
}

async function compile(input: FileList) {
  const source: VideoSource = await (await fetch('/source.json')).json();
  const { stage, scenes, language: locale, resolution, burnInSubtitles } = source;

  const subtitles = source.format.startsWith('subtitles-');
  const files = new Map(Array.from(input, (file) => ['media/' + file.name, file]));
  const blobs = new Map<string, Blob>();
  const paths = new Map<Blob, string>();
  for (const { path, mime } of Object.values(source.media)) {
    const file = files.get(path);
    if (!file) throw new Error('Missing package file');
    const blob = file.slice(0, file.size, mime);
    blobs.set(path, blob);
    paths.set(blob, path);
  }
  // Picks the glyph shapes of a language for characters several of them share.
  document.documentElement.lang = locale;
  document.body.style.fontFamily = "'Inter Variable', ui-sans-serif, system-ui, sans-serif";
  pointSlideFonts(source.media, blobs);
  await document.fonts.ready;
  const { ir, project } = await compileStage(
    { id: stage.id, name: stage.name || 'classroom' },
    scenes,
    sourceDeps(source, async (path) => blobs.get(path)!, {
      measureSlideElementGeometry: subtitles ? undefined : measureSlideElementGeometry,
    }),
    resolution,
    locale,
  );
  const skipped = skippedVideos(ir);
  if (subtitles)
    return {
      skipped,
      files: [],
      text: source.format === 'subtitles-srt' ? toSrt(ir.subtitles) : toVtt(ir.subtitles),
    };
  const { files: output, missing } = await project(
    resolveVideoExportCta(source.cta),
    burnInSubtitles,
  );
  if (
    missing.some((path) =>
      ir.assets.entries.some((entry) => entry.kind === 'frame' && entry.path === path),
    )
  )
    throw new Error('Slide capture failed');
  return {
    skipped,
    files: Array.from(output, ([path, blob]) => ({ path, blob, source: paths.get(blob) })),
  };
}

Object.assign(window, { compile });

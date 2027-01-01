import { slideToPng } from '@openmaic/renderer/snapshot';
import type { Slide } from '@openmaic/dsl';
import type { VideoTimeline } from '@/lib/video-export';
import type { Scene } from '@/lib/types/stage';
import { slideFillImages, slideMediaReferenceSlots } from '@/lib/media/slide-media-slots';
import { toDataUri } from '@/lib/export/inline-assets-shared';
import { videoRef, type VideoTimelineRecords } from './source';

function blobWithType(blob: Blob, mimeType: string): Blob {
  return blob.type ? blob : new Blob([blob], { type: mimeType });
}

/** Per-decode timeout (ms) so a video whose metadata/frame never loads can't wedge export. */
const FIRST_FRAME_TIMEOUT_MS = 8000;

// A still snapshot needs a poster outside the clip's play window.
function decodeFirstFrame(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    let settled = false;
    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      video.removeAttribute('src');
      resolve(value);
    };
    const timer = setTimeout(() => done(null), FIRST_FRAME_TIMEOUT_MS);
    const capture = () => {
      try {
        if (video.videoWidth === 0 || video.videoHeight === 0) return done(null);
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) return done(null);
        ctx.drawImage(video, 0, 0);
        done(canvas.toDataURL('image/png'));
      } catch {
        // CORS-tainted frame or draw failure.
        done(null);
      }
    };
    video.onloadeddata = () => {
      // Nudge off frame 0 so decoders that hold a black pre-roll frame yield a
      // real image; `seeked` then fires with the frame painted.
      if (video.readyState >= 2 && video.currentTime === 0 && video.duration > 0) {
        video.currentTime = Math.min(0.1, video.duration / 2);
      } else {
        capture();
      }
    };
    video.onseeked = capture;
    video.onerror = () => done(null);
    video.src = url;
  });
}

async function renderFrame(source: Slide, { media, videos }: VideoTimelineRecords, width: number) {
  const slide = structuredClone(source);
  const urls: string[] = [];
  function objectUrl(blob: Blob) {
    const url = URL.createObjectURL(blob);
    urls.push(url);
    return url;
  }
  function imageUrl(ref: string | undefined) {
    if (!ref || ref.startsWith('data:')) return ref;
    const record = media.get(ref);
    return record?.kind === 'image'
      ? objectUrl(blobWithType(record.blob, record.mime || 'image/png'))
      : undefined;
  }
  try {
    for (const slot of slideMediaReferenceSlots(slide)) {
      if (slot.kind === 'background-image' || slot.kind === 'image-src') {
        slot.write(imageUrl(slot.read()));
      } else if (slot.kind === 'video-src' && slot.element?.type === 'video') {
        const element = slot.element;
        const ref = videoRef(element);
        element.poster = imageUrl(element.poster);
        if (ref?.startsWith('data:')) {
          element.src = ref;
          continue;
        }
        const record = ref ? media.get(ref) : undefined;
        if (record?.kind !== 'video' || videos.get(record.id) === null) {
          element.src = '';
          continue;
        }
        const blob = blobWithType(record.blob, record.mime || 'video/mp4');
        element.src = objectUrl(blob);
        if (!element.poster) element.poster = (await decodeFirstFrame(blob)) ?? undefined;
      }
    }
    // Chart symbols embed the picture inside an SVG image, which needs inline bytes.
    for (const { ref, write } of slideFillImages(slide)) {
      if (ref.startsWith('data:')) continue;
      const record = media.get(ref);
      write(
        record?.kind === 'image'
          ? toDataUri(new Uint8Array(await record.blob.arrayBuffer()), record.mime || 'image/png')
          : undefined,
      );
    }
    await globalThis.document?.fonts?.ready;
    const output = await slideToPng(slide, {
      width,
      pixelRatio: 1,
      backgroundColor: '#ffffff',
      format: 'blob',
    });
    return output instanceof Blob ? output : await fetch(output).then((r) => r.blob());
  } finally {
    for (const url of urls) URL.revokeObjectURL(url);
  }
}

export async function collectVideoAssets(
  ir: VideoTimeline,
  scenes: Scene[],
  records: VideoTimelineRecords,
  { frameWidth }: { frameWidth: number },
) {
  const blobs = new Map<string, Blob>();
  const missing: string[] = [];
  const sceneById = new Map(scenes.map((scene) => [scene.id, scene]));
  for (const { assetId, kind, path, present, dedupOf } of ir.assets.entries) {
    if (!present || dedupOf || blobs.has(path)) continue;
    let bytes: Blob | null | undefined;
    if (kind === 'frame') {
      const content = assetId.startsWith('frame:')
        ? sceneById.get(assetId.slice(6))?.content
        : undefined;
      if (content?.type === 'slide') {
        try {
          bytes = await renderFrame(content.canvas, records, frameWidth);
        } catch {
          // Report the missing frame and continue collecting the remaining assets.
        }
      }
    } else if (kind === 'audio') bytes = records.audio.get(assetId);
    else if (kind === 'video') bytes = records.videos.get(assetId);
    else if (kind === 'html') {
      const html = records.html.get(assetId);
      if (html) bytes = new Blob([html], { type: 'text/html;charset=utf-8' });
    } else {
      bytes = records.media.get(assetId)?.blob;
    }
    if (bytes) blobs.set(path, bytes);
    else missing.push(path);
  }
  return { blobs, missing };
}

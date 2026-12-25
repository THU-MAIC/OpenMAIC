'use client';

import { useMediaGenerationStore, type MediaTask } from '@/lib/store/media-generation';
import type { Slide, PPTVideoElement } from '@openmaic/dsl';
import type { Scene } from '@/lib/types/stage';
import {
  assertPptxMediaReferenceParity,
  derivePptxMediaReferenceSet,
  exportPptx,
} from '@openmaic/exporter/pptx';
import { toDataUri } from '@openmaic/exporter/html';
import { createLogger } from '@/lib/logger';
import { collectSpeechText } from './narration';
import type { PptxDeckEntry } from './pptx-scene-placeholders';
import { isPptxManifestForeignRef, resolvePptxMediaBinding } from './pptx-media-binding';
import { resolveStoredBytes } from '@/lib/media/resolve-stored-bytes';
import {
  isConcreteMediaAddress,
  renderableMediaUrl,
  type MediaTaskState,
} from '@/lib/media/resolve-media-ref';
import { lookupMediaTask, resolveVideoMediaForElement } from '@/lib/media/media-task-resolution';

const log = createLogger('ExportPPTX');

/**
 * Resolve one media ref to an embeddable PPTX source through the shared
 * resolver, so no export-element branch carries its own fallback chain.
 *
 * An opaque ref (allocated id or legacy placeholder) resolves pool-first via
 * {@link resolveStoredBytes} -- then the compatibility row, then the task's
 * resolved URL, every level gated on the media-resolution state machine -- and
 * embeds as a data URL. A concrete address resolves to itself through the
 * state machine and keeps the caller's legacy fetch path. Returns '' when no
 * level yields a renderable source; the caller skips the element.
 */
async function resolvePptxEmbeddableSrc(
  ref: string | undefined,
  task: MediaTaskState | undefined,
  stageId?: string,
): Promise<string> {
  if (!ref) return '';
  if (!isConcreteMediaAddress(ref)) {
    const stored = await resolveStoredBytes(ref, {
      stageId,
      resolutionGating: true,
      loadCompatRow: true,
      taskUrlFallback: true,
      fetchPolicy: { requireOk: true, requireNonEmpty: false },
    });
    if (stored) return toDataUri(new Uint8Array(await stored.arrayBuffer()), stored.type);
  }
  const tasks = useMediaGenerationStore.getState().tasks;
  const effectiveTask = task ?? lookupMediaTask(tasks, ref, stageId);
  return renderableMediaUrl(resolvePptxMediaBinding(ref, effectiveTask).resolution) ?? '';
}

function captureVideoPoster(src: string, width: number, height: number): Promise<string> {
  if (typeof document === 'undefined')
    return Promise.reject(new Error('Video capture requires a browser'));
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    const cleanup = () => {
      clearTimeout(timer);
      video.onloadeddata = video.onseeked = video.onerror = null;
      video.removeAttribute('src');
      video.load();
    };
    const fail = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error('Video frame capture timeout')), 10_000);
    video.crossOrigin = 'anonymous';
    video.muted = true;
    video.preload = 'auto';
    video.onloadeddata = () => {
      video.currentTime = 0;
    };
    video.onseeked = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth || width;
        canvas.height = video.videoHeight || height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('No canvas context');
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const poster = canvas.toDataURL('image/png');
        cleanup();
        resolve(poster);
      } catch (error) {
        fail(error);
      }
    };
    video.onerror = () => fail(new Error('Video load failed'));
    video.src = src;
  });
}

export async function buildSdkPptxBlob(
  slides: Slide[],
  slideScenes: Scene[],
  viewportRatio: number,
  viewportSize: number,
  ratioPx2Inch: number,
  ratioPx2Pt: number,
  stageId?: string,
  deck?: readonly PptxDeckEntry[],
): Promise<Blob> {
  const documentElements = slides.flatMap((slide) => slide.elements);
  const manifestRefs = derivePptxMediaReferenceSet(slides);
  assertPptxMediaReferenceParity(slides, manifestRefs);
  const videoBindings = new WeakMap<
    PPTVideoElement,
    ReturnType<typeof resolveVideoMediaForElement<MediaTask>>
  >();

  return exportPptx(slides, {
    viewportRatio,
    viewportSize,
    ratioPx2Inch,
    ratioPx2Pt,
    speakerNotes: slideScenes.map((scene) => collectSpeechText(scene)),
    deck: deck?.map((entry) => {
      if (entry.kind !== 'placeholder') return entry;
      const { scene, ...placeholder } = entry.placeholder;
      return {
        kind: 'placeholder',
        placeholder: {
          ...placeholder,
          notes: placeholder.sceneType === 'interactive' ? collectSpeechText(scene) : undefined,
        },
      };
    }),
    resolveMedia: async ({ ref, kind, video }) => {
      if (kind === 'pattern') return ref;
      let task: MediaTaskState | undefined;
      if (video) {
        let binding = videoBindings.get(video);
        if (!binding) {
          binding = resolveVideoMediaForElement(
            useMediaGenerationStore.getState().tasks,
            video,
            stageId,
            documentElements,
          );
          videoBindings.set(video, binding);
        }
        ref = kind === 'poster' ? binding.posterRef : binding.sourceRef;
        task = kind === 'poster' ? binding.posterTask : binding.task;
      }
      if (isPptxManifestForeignRef(ref, manifestRefs, task)) {
        throw new Error(
          `PPTX layout attempted to resolve a ref outside the asset manifest: ${ref}`,
        );
      }
      return resolvePptxEmbeddableSrc(ref, task, stageId);
    },
    fetchAsset: async (ref) => {
      const response = await fetch(ref);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.blob();
    },
    captureVideoPoster,
    onWarning: (message, error) => log.warn(message, error),
  });
}

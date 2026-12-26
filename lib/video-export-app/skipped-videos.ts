import type { VideoTimeline } from '@/lib/video-export';
/**
 * The videos the compile left out, once per slide element however often it is
 * played. A `play_video` whose element is no longer on the slide has no video to
 * miss, so it stays an ordinary diagnostic.
 */
export function skippedVideos(ir: VideoTimeline): number {
  const elements = new Set<string>();
  for (const scene of ir.scenes) {
    for (const video of scene.videos) {
      if (video.present || (!video.assetId && !video.geometry)) continue;
      elements.add(JSON.stringify([scene.id, video.elementId]));
    }
  }
  return elements.size;
}

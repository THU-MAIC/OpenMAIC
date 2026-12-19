'use client';

import { SlideThumbnail } from '@/components/slide-renderer/SlideThumbnail';
import type { SlideSceneThumbnailProps } from './types';

/**
 * A slide scene's thumbnail: its canvas, rendered by `SlideThumbnail`.
 *
 * The canvas is the scene's own (the sidebars), which fills its tile — or a
 * course cover's slide ({@link SlideSceneThumbnailProps.slide}), read with its
 * media already resolved and scaled into the cover box's width.
 */
export function SlideSceneThumbnail({
  scene,
  slide,
  size,
  viewportSize,
  viewportRatio,
  visible = true,
}: SlideSceneThumbnailProps) {
  const canvas = slide ?? scene?.content?.canvas;
  if (!canvas) return null;
  return (
    <SlideThumbnail
      slide={canvas}
      // The scene scopes a shared-ref media retry; a cover's slide has its media resolved already.
      sceneId={scene?.id}
      size={slide ? size : undefined}
      viewportSize={viewportSize}
      viewportRatio={viewportRatio ?? canvas.viewportRatio ?? 0.5625}
      visible={visible}
    />
  );
}

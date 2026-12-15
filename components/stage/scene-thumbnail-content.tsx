'use client';

import { SceneTypeThumbnail } from '@/components/stage/scene-thumbnails';
import type { SceneThumbnailProps } from '@/components/stage/scene-thumbnails/types';

/**
 * A scene's thumbnail, drawn by its scene type's slot: the one place each type
 * says how it is pictured (`SCENE_THUMBNAILS`). The editor's page rail and
 * playback's scene sidebar both render through it, so a scene is the same
 * picture in either — and the same picture a course cover
 * (`components/discovery/course-cover.tsx`) gives the scene it opens on.
 *
 * The caller owns the outer aspect-video card + ring; this only fills it.
 */
export function SceneThumbnailContent({ scene, ...frame }: SceneThumbnailProps) {
  return (
    // `contents`: the slot's own element stays the card's child, so the wrapper moves no layout.
    <div className="contents" data-testid="scene-thumbnail" data-scene-type={scene.type}>
      <SceneTypeThumbnail scene={scene} {...frame} />
    </div>
  );
}

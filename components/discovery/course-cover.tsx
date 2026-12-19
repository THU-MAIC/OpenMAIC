'use client';

import { SceneTypeThumbnail, SlideSceneThumbnail } from '@/components/stage/scene-thumbnails';
import type { CourseThumbnail } from '@/lib/utils/course-cover';

export interface CourseCoverProps {
  /** The course's cover, as its loader read it. */
  readonly cover: CourseThumbnail;
  /** The cover box's width in CSS pixels. */
  readonly size: number;
  /** Whether the card is near the viewport; a live cover renders only on screen. */
  readonly visible?: boolean;
  /** `false` draws every type as a still that runs nothing (a stacked folder tile's rear covers). */
  readonly live?: boolean;
  /** Text-free, for the smallest covers (the 64px chat chip). */
  readonly compact?: boolean;
}

/**
 * A course's cover, drawn through the thumbnail slot of the scene it opens on
 * — the slot the sidebars picture that scene with too
 * (`SceneThumbnailContent`), so a course's cover and its first page in the
 * classroom are one picture.
 *
 * A slide cover is the prepared slide `loadCourseCover` read (its media already
 * resolved), scaled into the cover box's width; every other cover is the scene
 * itself. The caller owns the cover box (16:9, clipped); this fills it.
 */
export function CourseCover(props: CourseCoverProps) {
  return (
    // `contents`: the slot's own element stays the cover box's child, so the wrapper moves no layout.
    <div
      className="contents"
      data-testid="course-cover"
      data-cover-type={props.cover.kind === 'slide' ? 'slide' : props.cover.scene.type}
    >
      <CoverThumbnail {...props} />
    </div>
  );
}

function CoverThumbnail({
  cover,
  size,
  visible = true,
  live = true,
  compact = false,
}: CourseCoverProps) {
  if (cover.kind === 'slide') {
    // A slide is a still, on screen or off: once loaded it stays drawn, as a
    // card's slide cover always has. `visible`, `live` and `compact` are for
    // what a cover draws live.
    return <SlideSceneThumbnail slide={cover.slide} size={size} />;
  }
  return (
    <SceneTypeThumbnail
      scene={cover.scene}
      size={size}
      visible={visible}
      live={live}
      compact={compact}
    />
  );
}

import type { Slide } from '@openmaic/dsl';

import type { Scene } from '@/lib/types/stage';

/**
 * The frame every scene-type thumbnail is drawn in: what a tile knows about
 * itself, as opposed to the scene it pictures.
 */
export interface SceneThumbnailFrame {
  /**
   * The tile's width in CSS pixels, when its caller has measured it. A course
   * cover's slide is scaled into it; a scene's own slide canvas fills its tile
   * instead. An interactive page's iframe always takes a width, so without one
   * it falls back to a fixed default.
   */
  readonly size?: number;
  /** Viewport width base of the deck a scene's slide canvas is fitted to. */
  readonly viewportSize?: number;
  /** Viewport aspect ratio (default 0.5625, 16:9) a slide box is sized by. */
  readonly viewportRatio?: number;
  /**
   * Whether the tile is near the viewport. Whatever a type draws live — a
   * slide canvas, an interactive page's iframe — is skipped when it is not,
   * and a still placeholder stands in. Default `true`.
   */
  readonly visible?: boolean;
  /**
   * `false` draws every type as a still picture that runs nothing (a stacked
   * folder tile's rear covers). Default `true`.
   */
  readonly live?: boolean;
  /**
   * Text-free, for a tile too small to read a picture's content in: the 64px
   * chat course chip. A type whose picture is its content (a quiz's first
   * question, a project's title) shows its generic mockup instead.
   */
  readonly compact?: boolean;
}

/** A thumbnail drawn from the scene it pictures. */
export type SceneThumbnailProps = SceneThumbnailFrame & { readonly scene: Scene };

/** A slot's props for scene type `T`: the frame, and a scene of that type. */
export type SceneThumbnailSlotProps<T extends Scene['type']> = SceneThumbnailFrame & {
  readonly scene: Extract<Scene, { type: T }>;
};

/** A slide scene: the one type whose thumbnail is also drawn from a slide held apart from its scene. */
export type SlideScene = Extract<Scene, { type: 'slide' }>;

/**
 * The slide slot's input: the scene, or — for a course cover — the slide on
 * its own. A cover's slide reaches the surfaces after `loadCourseCover`
 * resolved its media into object URLs, and is then shown without its scene.
 */
export interface SlideSceneThumbnailProps extends SceneThumbnailFrame {
  readonly scene?: SlideScene;
  readonly slide?: Slide;
}

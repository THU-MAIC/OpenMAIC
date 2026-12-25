import type { Slide, WidgetType } from '@openmaic/dsl';

import type { Scene } from '@/lib/types/stage';

/**
 * The static cover of an interactive page: its title and widget kind, read
 * from the scene record — a picture of the page, never the page itself (the
 * interactive scene type's thumbnail slot renders the page live in a sandboxed
 * iframe, see `components/stage/scene-thumbnails/interactive.tsx`). This is
 * what that slot draws instead whenever the page is not rendered live: off
 * screen, as a still, or for a page with neither HTML nor a URL.
 */
export interface InteractiveCoverData {
  /** The interactive scene's title, trimmed; may be empty. */
  readonly title: string;
  /** The interactive scene's widget kind, when it declares one. */
  readonly widgetType: WidgetType | null;
}

/** The scene shape {@link interactiveCoverOf} reads. */
interface InteractiveCoverScene {
  readonly title?: string | null;
  readonly content: {
    readonly type: 'interactive';
    readonly widgetType?: WidgetType | null;
    readonly widgetConfig?: { readonly type?: WidgetType | null } | null;
  } | null;
}

/**
 * The static cover data of one interactive scene.
 *
 * Deliberately structural — an app `Scene` and a raw persisted scene record
 * both fit — so the thumbnail slot and its tests read a scene the same way.
 */
export function interactiveCoverOf(scene: InteractiveCoverScene): InteractiveCoverData {
  return {
    title: (scene.title ?? '').trim(),
    // A scene may declare its kind only through the widget's own config.
    widgetType: scene.content?.widgetType ?? scene.content?.widgetConfig?.type ?? null,
  };
}

/**
 * The scene a course's cover is drawn from: its first scene, whatever its
 * type — the one the classroom opens on when it holds no cursor. Scenes are
 * listed in display order.
 */
export function coverScene(scenes: readonly Scene[]): Scene | null {
  return scenes[0] ?? null;
}

/** A course's cover scene when it is not a slide: pictured through its scene type's thumbnail slot, from the scene itself. */
export type CourseCoverScene = Exclude<Scene, { type: 'slide' }>;

/**
 * A course's cover: its first scene ({@link coverScene}). A slide reaches the
 * surfaces as the prepared slide — `loadCourseCover` has resolved its media,
 * and the library's thumbnail cache keeps it. Every other type reaches them as
 * the scene, which its thumbnail slot pictures. `null` at a loader boundary
 * means the course has no scene.
 */
export type CourseThumbnail =
  | { readonly kind: 'slide'; readonly slide: Slide }
  | { readonly kind: 'scene'; readonly scene: CourseCoverScene };

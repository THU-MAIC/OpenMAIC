'use client';

import type { ComponentType } from 'react';
import type { SceneType } from '@openmaic/dsl';
import { BookOpen } from 'lucide-react';
import { InteractiveSceneThumbnail } from './interactive';
import { PblSceneThumbnail } from './pbl';
import { QuizSceneThumbnail } from './quiz';
import { SlideSceneThumbnail } from './slide';
import type { SceneThumbnailProps, SceneThumbnailSlotProps } from './types';

// The one slot that is also drawn from a slide held apart from its scene: a course cover's.
export { SlideSceneThumbnail } from './slide';

type SceneThumbnailSlots = {
  readonly [T in SceneType]: ComponentType<SceneThumbnailSlotProps<T>>;
};

/**
 * Every scene type's thumbnail: how a scene of that type is pictured, in one
 * place. Keyed by `SceneType`, so a type the contract gains without an entry
 * here does not compile — and a scene type without a thumbnail cannot reach
 * a surface.
 *
 * Each slot takes a scene narrowed to its own type and the frame every tile
 * knows (`SceneThumbnailFrame`). The sidebars (`SceneThumbnailContent`) and
 * every course cover (`components/discovery/course-cover.tsx`) render through
 * it, so a scene is the same picture wherever it appears.
 */
export const SCENE_THUMBNAILS: SceneThumbnailSlots = {
  slide: SlideSceneThumbnail,
  quiz: QuizSceneThumbnail,
  interactive: InteractiveSceneThumbnail,
  pbl: PblSceneThumbnail,
};

/**
 * The slot that pictures a scene of `type`, or undefined for a type this build
 * does not know — a document written by a newer client.
 */
function sceneThumbnailSlot(type: string): ComponentType<SceneThumbnailProps> | undefined {
  // Widened on purpose: a type that is not a key is a miss, not an error. Own
  // keys only — a document's scene types are not validated where they are
  // read, and a name like "constructor" must not answer with what the registry
  // inherits from Object.
  if (!Object.hasOwn(SCENE_THUMBNAILS, type)) return undefined;
  return (SCENE_THUMBNAILS as Partial<Record<string, ComponentType<SceneThumbnailProps>>>)[type];
}

/**
 * A scene's thumbnail, drawn by its scene type's slot from
 * {@link SCENE_THUMBNAILS}: the one dispatch every surface goes through. A
 * scene of a type this build does not know gets {@link UnknownSceneThumbnail}.
 */
export function SceneTypeThumbnail(props: SceneThumbnailProps) {
  return <Slot slot={sceneThumbnailSlot(props.scene.type) ?? UnknownSceneThumbnail} {...props} />;
}

/**
 * Draws the scene with the slot chosen for it. The slot arrives as a prop: one
 * of the statically declared slot components is selected per scene, and none
 * is made while rendering, so each keeps its place in the tree across renders.
 */
function Slot({
  slot: Slot,
  ...props
}: SceneThumbnailProps & { readonly slot: ComponentType<SceneThumbnailProps> }) {
  return <Slot {...props} />;
}

/**
 * A scene of a type this build does not know (a document written by a newer
 * client): its type, and nothing invented about a page this build cannot draw.
 */
function UnknownSceneThumbnail({ scene }: SceneThumbnailProps) {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-gray-50 text-gray-300 dark:bg-gray-800 dark:text-gray-500">
      <BookOpen className="h-4 w-4" />
      <span className="text-[9px] font-bold uppercase tracking-wider opacity-80">{scene.type}</span>
    </div>
  );
}

'use client';

import type { ReactNode } from 'react';
import { useOptionalI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils';

/** The violet-to-purple of the quiz page's own button, as a tag, an option's key and the project's button wear it. */
export const TYPE_GRADIENT = 'bg-[linear-gradient(135deg,#7c3aed_0%,#a855f7_100%)]';

/** The size of the mark in a tag, by the width of the tile it is drawn in. */
export const TYPE_ICON = 'size-1.5 shrink-0 @min-[120px]:size-2 @min-[260px]:size-[9px]';

/**
 * A page type's name, in the reader's language: the name the course generator
 * already gives the type, so the covers add no copy of their own. Where the
 * app's translations do not reach the thumbnail, there is none, and the tag
 * shows its mark alone.
 */
export function useSceneTypeLabel(key: string): string {
  return useOptionalI18n()?.t(key) ?? '';
}

/**
 * The tag that names a page's type at the top of a quiz's or a project's
 * cover. A slide's cover carries none, so the three are told apart at a glance
 * in a rail — which the pages' own look did not do, drawn as they are after
 * the slides — and it is the page's own furniture: the project's opening page
 * wears a tag like it. A tile under 120 CSS pixels wide gets the mark alone,
 * and a mockup drawn for a compact tile never the name.
 */
export function SceneTypeTag({
  icon,
  label = '',
  labelFrom120px = false,
}: {
  readonly icon: ReactNode;
  readonly label?: string;
  /** A mockup's: the name waits for a tile wide enough to set it in. */
  readonly labelFrom120px?: boolean;
}) {
  return (
    <span
      className={cn(
        TYPE_GRADIENT,
        'inline-flex h-[10px] shrink-0 items-center gap-[2px] self-start rounded-full px-1 text-[7.5px] font-semibold leading-none text-white shadow-[0_1px_2px_rgba(124,58,237,.35),inset_0_1px_0_rgba(255,255,255,.28)] @min-[120px]:h-[14px] @min-[120px]:gap-[3px] @min-[120px]:px-1.5 @min-[215px]:text-[8px] @min-[260px]:h-[15px] @min-[260px]:text-[8.5px]',
      )}
    >
      {icon}
      {label && <span className={cn(labelFrom120px && 'hidden @min-[120px]:inline')}>{label}</span>}
    </span>
  );
}

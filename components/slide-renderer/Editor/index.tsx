'use client';

import type { PPTElementLink } from '@openmaic/dsl';
import { RendererScreenCanvas } from './RendererScreenCanvas';

/** Classroom playback canvas for a slide scene. */
export function SlideEditor({
  onLinkClick,
}: {
  readonly onLinkClick?: (link: PPTElementLink) => void;
}) {
  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 overflow-hidden">
        <RendererScreenCanvas onLinkClick={onLinkClick} />
      </div>
    </div>
  );
}

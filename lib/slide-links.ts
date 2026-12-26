import type { PPTElementLink } from '@openmaic/dsl';
import type { Scene } from '@/lib/types/stage';

/**
 * Follow a link clicked on a slide: a page of the course through `goTo` with
 * its index, a web address in a new tab. A page that is gone does nothing.
 */
export function followSlideLink(
  link: PPTElementLink,
  scenes: readonly Pick<Scene, 'content'>[],
  goTo: (index: number) => void,
): void {
  if (link.type === 'slide') {
    const index = scenes.findIndex(
      ({ content }) => content.type === 'slide' && content.canvas.id === link.target,
    );
    if (index >= 0) goTo(index);
  } else if (/^(https?|mailto):/i.test(link.target)) {
    window.open(link.target, '_blank', 'noopener,noreferrer');
  }
}

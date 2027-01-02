'use client';

import { ThumbnailInteractive } from '@/components/slide-renderer/components/ThumbnailInteractive';
import { InteractiveCover } from '@/components/discovery/interactive-cover';
import { interactiveCoverOf } from '@/lib/utils/course-cover';
import type { SceneThumbnailSlotProps } from './types';

/** The iframe's inner width when the tile's is not known: the editor rail sizes its tiles in CSS. */
const FALLBACK_SIZE = 200;

/**
 * An interactive page's thumbnail: the page itself, live, in the scaled,
 * sandboxed, non-interactive iframe the sidebars have always used
 * (`ThumbnailInteractive`) — fresh from the current scene, with no cache to go
 * stale. A page with HTML or a URL is drawn live, as the classroom plays either.
 *
 * Whenever it is not — the tile is off-screen, `live` is off, or the page has
 * neither — the static cover stands in (`InteractiveCover`): a picture of the
 * page that runs nothing.
 */
export function InteractiveSceneThumbnail({
  scene,
  size,
  visible = true,
  live = true,
  compact = false,
}: SceneThumbnailSlotProps<'interactive'>) {
  const content = scene.content;
  if (live && visible && (content?.html || content?.url)) {
    return (
      // Inert, not just pointer-transparent: a live cover can sit inside a
      // button, and Tab must not reach the links and forms of the page it shows.
      <div inert className="flex h-full w-full items-center justify-center">
        <ThumbnailInteractive content={content} size={size ?? FALLBACK_SIZE} />
      </div>
    );
  }
  return <InteractiveCover cover={interactiveCoverOf(scene)} compact={compact} />;
}

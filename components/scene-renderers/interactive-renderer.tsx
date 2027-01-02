'use client';

import { useId, useRef, useEffect } from 'react';
import { useIsPresent } from 'motion/react';
import type { InteractiveContent } from '@/lib/types/stage';
import { useInteractiveIframePool } from '@/lib/store/interactive-iframe-pool';
import { visibleClientRect } from '@/lib/edit/visible-client-rect';

// The mobile portal rotates with the classroom. Measure its untransformed layout
// so the iframe and its placeholder undergo the same transform exactly once.
function stageLayoutBox(element: HTMLElement, stage: HTMLElement) {
  let left = 0;
  let top = 0;
  for (
    let node: HTMLElement | null = element;
    node && node !== stage;
    node = node.offsetParent as HTMLElement | null
  ) {
    const parent = node.offsetParent as HTMLElement | null;
    left += node.offsetLeft + (parent?.clientLeft ?? 0);
    top += node.offsetTop + (parent?.clientTop ?? 0);
  }
  for (
    let parent = element.parentElement;
    element !== stage && parent && parent !== stage;
    parent = parent.parentElement
  ) {
    left -= parent.scrollLeft;
    top -= parent.scrollTop;
  }
  return { left, top, width: element.offsetWidth, height: element.offsetHeight };
}

interface InteractiveRendererProps {
  readonly content: InteractiveContent;
  readonly sceneId: string;
}

/**
 * Placeholder for an interactive scene. The actual iframe lives in the stable
 * `InteractiveIframeHost` (keyed by sceneId) so it survives remounts (#619);
 * this component only (1) registers the scene's content in the keep-alive pool,
 * (2) marks it active/visible while mounted, and (3) reports its on-screen rect
 * so the host can position the iframe over this slot. On unmount it hides the
 * iframe but never evicts it — that preserves the document for a zero-reload
 * return on the next mount.
 */
export function InteractiveRenderer({ content, sceneId }: InteractiveRendererProps) {
  const slotRef = useRef<HTMLDivElement>(null);
  const isPresent = useIsPresent();
  // Unique per mounted placeholder instance — its visibility ownership token, so
  // a stale unmount during the mode cross-fade can't hide a newer instance.
  const owner = useId();
  const mount = useInteractiveIframePool((s) => s.mount);
  const setRect = useInteractiveIframePool((s) => s.setRect);
  const claim = useInteractiveIframePool((s) => s.claim);
  const release = useInteractiveIframePool((s) => s.release);
  const setActive = useInteractiveIframePool((s) => s.setActive);

  // An exiting chrome can return before AnimatePresence unmounts it.
  // Claim on entry so a reused slot takes ownership back from the exiting one.
  useEffect(() => {
    if (!isPresent) return;
    mount(sceneId, {
      sourceHtml: content.html,
      src: content.html ? undefined : content.url,
    });
    setActive(sceneId);
    claim(sceneId, owner);
    return () => release(sceneId, owner);
  }, [isPresent, sceneId, owner, content.html, content.url, mount, setActive, claim, release]);

  // Track this slot's screen rect for the host. rAF loop mirrors useTrackedRect:
  // one getBoundingClientRect read resolves canvas scale, viewport offset and
  // scroll, following the box through every resize / layout change.
  useEffect(() => {
    if (!isPresent) return;
    let raf = 0;
    const measure = () => {
      const node = slotRef.current;
      if (node) {
        const stage = node.closest<HTMLElement>('[data-classroom-stage][data-mobile="true"]');
        const measure = stage
          ? (element: Element) => stageLayoutBox(element as HTMLElement, stage)
          : undefined;
        const r = measure ? measure(node) : node.getBoundingClientRect();
        const clip = visibleClientRect(
          node,
          measure,
          stage ?? node.ownerDocument.fullscreenElement,
        );
        setRect(sceneId, { left: r.left, top: r.top, width: r.width, height: r.height }, clip);
      }
      raf = requestAnimationFrame(measure);
    };
    raf = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(raf);
  }, [isPresent, sceneId, setRect]);

  return <div ref={slotRef} className="w-full h-full" aria-hidden />;
}

'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import './opening-letter-spotlight.css';

/** The anchor stays with the avatar. The sealed envelope and its backdrop live in the
 * browser's modal layer, above the editor, embedded preview and classroom controls. */
export function OpeningLetterSpotlight({
  active,
  label,
  children,
}: {
  active: boolean;
  label: string;
  children: ReactNode;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const slot = anchor.current;
    const surface = dialog.current;
    if (!active || !slot || !surface) return;
    const place = () => {
      const rect = slot.getBoundingClientRect();
      if (!rect.width || !rect.height || !slot.clientWidth || !slot.clientHeight) return;
      // The classroom may scale the whole playback stage. A top-layer dialog uses viewport
      // coordinates, so apply the same scale to its type, glow and flight path as to its anchor.
      surface.style.left = `${rect.left}px`;
      surface.style.top = `${rect.top}px`;
      surface.style.width = `${slot.clientWidth}px`;
      surface.style.height = `${slot.clientHeight}px`;
      surface.style.transform = `scale(${rect.width / slot.clientWidth}, ${rect.height / slot.clientHeight})`;
      if (!surface.open) surface.showModal();
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(slot);
    const area = slot.closest('[data-companion-content]');
    if (area) observer.observe(area);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    document.addEventListener('fullscreenchange', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      document.removeEventListener('fullscreenchange', place);
      if (surface.open) surface.close();
    };
  }, [active]);
  return (
    <div ref={anchor} className="pbl-letter-spotlight-anchor" data-active={active || undefined}>
      <dialog
        ref={dialog}
        aria-label={label}
        data-pbl-letter-spotlight=""
        className="pbl-letter-spotlight"
        onCancel={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.key === 'Tab') {
            event.preventDefault();
            event.currentTarget.querySelector('button')?.focus({ preventScroll: true });
          }
        }}
      >
        {children}
      </dialog>
    </div>
  );
}

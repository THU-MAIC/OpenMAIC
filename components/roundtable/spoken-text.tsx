'use client';

import { useEffect, useRef, type RefObject } from 'react';
import { useSpeechPositionStore } from '@/lib/store/speech-position';

/**
 * A speech bubble's words. While the voice reports where it is in them, the
 * sentence being said is highlighted and the bubble scrolls to keep its place.
 */
export function SpokenText({
  text,
  scrollRef,
}: {
  readonly text: string;
  /** The scrolling element around the text. */
  readonly scrollRef: RefObject<HTMLElement | null>;
}) {
  const position = useSpeechPositionStore((s) => (s.text === text ? s.position : null));
  const sentence = useRef<HTMLSpanElement>(null);
  const start = position?.start ?? 0;
  const at = position?.at ?? -1;

  useEffect(() => {
    const box = scrollRef.current;
    const words = sentence.current?.firstChild;
    if (at < 0 || !box || !words) return;
    const range = document.createRange();
    range.setStart(words, at - start);
    range.setEnd(words, at - start + 1);
    const line = range.getBoundingClientRect();
    const view = box.getBoundingClientRect();
    // Move on while the next line is still to come, so the voice never reads a hidden one.
    if (line.top >= view.top && line.bottom + line.height <= view.bottom) return;
    box.scrollTo({ top: box.scrollTop + line.top - view.top - line.height, behavior: 'smooth' });
  }, [at, start, scrollRef]);

  if (!position) return <>{text}</>;
  return (
    <>
      {text.slice(0, position.start)}
      <span
        ref={sentence}
        data-speaking
        className="rounded-sm bg-purple-100 box-decoration-clone dark:bg-purple-500/30"
      >
        {text.slice(position.start, position.end)}
      </span>
      {text.slice(position.end)}
    </>
  );
}

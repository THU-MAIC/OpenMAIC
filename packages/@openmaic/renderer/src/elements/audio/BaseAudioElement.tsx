'use client';

import { Pause, Volume2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { PPTAudioElement } from '@openmaic/dsl';

export interface BaseAudioElementProps {
  readonly elementInfo: PPTAudioElement;
}

/**
 * The audio affordance belongs to the renderer rather than the editor UI so
 * read-only slide previews can play it directly. Editing mode layers its hit
 * targets above this button, keeping selection and transform gestures intact.
 *
 * The sound plays from an element of the page, so a host can pause it with the
 * other media of a slide; the button follows the state of that element.
 */
export function BaseAudioElement({ elementInfo }: BaseAudioElementProps) {
  const available = Boolean(elementInfo.src);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const audio = audioRef.current;
    return () => audio?.pause();
  }, [elementInfo.id, elementInfo.src]);

  const togglePlayback = () => {
    const audio = audioRef.current;
    if (!audio || !elementInfo.src) return;
    if (playing) {
      audio.pause();
      return;
    }
    // Setting the source starts over: a paused sound goes on from where it was.
    if (audio.error || audio.getAttribute('src') !== elementInfo.src) audio.src = elementInfo.src;
    audio.play().catch(() => setPlaying(false));
  };

  return (
    <div
      className="base-element-audio element-content"
      data-audio-element=""
      style={{
        height: `${elementInfo.height}px`,
        left: `${elementInfo.left}px`,
        pointerEvents: 'none',
        position: 'absolute',
        top: `${elementInfo.top}px`,
        width: `${elementInfo.width}px`,
      }}
    >
      <audio
        ref={audioRef}
        loop={elementInfo.loop}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onError={() => setPlaying(false)}
      />
      <button
        type="button"
        aria-label={playing ? 'Pause audio' : 'Play audio'}
        aria-pressed={playing}
        disabled={!available}
        onClick={togglePlayback}
        style={{
          alignItems: 'center',
          background: playing ? elementInfo.color : 'transparent',
          border: 0,
          borderRadius: '50%',
          color: playing ? '#ffffff' : available ? elementInfo.color : '#a1a1aa',
          cursor: available ? 'pointer' : 'not-allowed',
          display: 'flex',
          height: '40px',
          justifyContent: 'center',
          left: '50%',
          padding: 0,
          pointerEvents: 'auto',
          position: 'absolute',
          top: '50%',
          transform: `rotate(${elementInfo.rotate}deg)`,
          translate: '-50% -50%',
          transition: 'background-color 120ms ease, color 120ms ease',
          width: '40px',
        }}
      >
        {playing ? (
          <Pause aria-hidden="true" size={22} />
        ) : (
          <Volume2 aria-hidden="true" size={28} />
        )}
      </button>
    </div>
  );
}

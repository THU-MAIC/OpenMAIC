'use client';

import type { ReactNode, SyntheticEvent } from 'react';
import type { PPTVideoElement } from '@openmaic/dsl';

export interface BaseVideoElementProps {
  elementInfo: PPTVideoElement;
  /**
   * Optional render slot to replace the default video element with custom
   * playback, lazy media resolution, or placeholder UI.
   */
  renderVideo?: (element: PPTVideoElement) => ReactNode;
  /** Enable pointer events for native controls or custom video UI. */
  interactive?: boolean;
}

function stopEventPropagation(event: SyntheticEvent): void {
  event.stopPropagation();
}

function VideoPlaceholder() {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'rgba(0, 0, 0, 0.1)',
        borderRadius: '4px',
      }}
    >
      <svg
        style={{ width: '48px', height: '48px', color: '#9ca3af' }}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <polygon points="5 3 19 12 5 21 5 3" />
      </svg>
    </div>
  );
}

export function BaseVideoElement({
  elementInfo,
  renderVideo,
  interactive = true,
}: BaseVideoElementProps) {
  const { left, top, width, height, rotate, src, poster } = elementInfo;

  let mediaNode: ReactNode;
  if (renderVideo) {
    mediaNode = renderVideo(elementInfo);
  } else if (src || poster) {
    // Render <video> whenever a playable source or poster preview is available.
    mediaNode = (
      <video
        style={{ width: '100%', height: '100%', objectFit: 'contain' }}
        {...(src ? { src } : {})}
        poster={poster}
        preload="metadata"
        controls={Boolean(src)}
        playsInline
      />
    );
  } else {
    mediaNode = <VideoPlaceholder />;
  }

  return (
    <div
      className="base-element-video element-content"
      data-video-element
      style={{
        position: 'absolute',
        top: `${top}px`,
        left: `${left}px`,
        width: `${width}px`,
        height: `${height}px`,
        pointerEvents: interactive ? 'auto' : 'none',
      }}
      onClick={interactive ? stopEventPropagation : undefined}
      onPointerDown={interactive ? stopEventPropagation : undefined}
    >
      <div
        style={{
          width: '100%',
          height: '100%',
          transform: `rotate(${rotate}deg)`,
        }}
      >
        {mediaNode}
      </div>
    </div>
  );
}

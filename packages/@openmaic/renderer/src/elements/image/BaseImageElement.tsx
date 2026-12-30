'use client';

import type { CSSProperties, ReactNode } from 'react';
import type { PPTImageElement } from '@openmaic/dsl';
import { useOptionalSlideContext } from '../../context';
import { useElementFlip } from '../shared/useElementFlip';
import { useElementShadow } from '../shared/useElementShadow';
import { ImageOutline } from './ImageOutline';
import { useClipImage } from './useClipImage';
import { useFilter } from './useFilter';

export interface BaseImageElementProps {
  elementInfo: PPTImageElement;
  /**
   * Optional render slot to replace the default prepared image.
   * Receives `(element, resolvedSrc, defaultContent)` and returns the
   * authoritative node (including `null` to suppress rendering).
   */
  renderImage?: (
    element: PPTImageElement,
    resolvedSrc: string,
    defaultContent: ReactNode,
  ) => ReactNode;
}

/**
 * Build intersecting horizontal and vertical linear-gradient masks to feather
 * all four edges of an image by `featherPx`. Snapshot capture reads the
 * corresponding `data-soft-edge` attribute when rasterizing without CSS masks.
 */
function buildSoftEdgeMaskStyle(featherPx: number | undefined): CSSProperties {
  if (!featherPx || featherPx <= 0) {
    return {};
  }
  const axisGradient = (direction: string) =>
    `linear-gradient(${direction}, transparent 0, #000 ${featherPx}px, #000 calc(100% - ${featherPx}px), transparent 100%)`;
  const combinedMask = `${axisGradient('to right')}, ${axisGradient('to bottom')}`;

  return {
    maskImage: combinedMask,
    WebkitMaskImage: combinedMask,
    maskComposite: 'intersect',
    WebkitMaskComposite: 'source-in',
    maskRepeat: 'no-repeat',
    WebkitMaskRepeat: 'no-repeat',
  } as CSSProperties;
}

export function BaseImageElement({ elementInfo, renderImage }: BaseImageElementProps) {
  const { left, top, width, height, rotate, src, colorMask, shadow, flipH, flipV, filters } =
    elementInfo;

  const { shadowStyle } = useElementShadow(shadow);
  const { flipStyle } = useElementFlip(flipH, flipV);
  const { clipShape, imgPosition } = useClipImage(elementInfo);
  const { filter } = useFilter(filters);
  const classroomSizing = useOptionalSlideContext()?.classroomSizing;

  const softEdge =
    elementInfo.softEdge && elementInfo.softEdge > 0 ? elementInfo.softEdge : undefined;
  const softEdgeMaskStyle = buildSoftEdgeMaskStyle(softEdge);

  const defaultContent = src ? (
    <>
      <img
        src={src}
        draggable={false}
        data-soft-edge={softEdge || undefined}
        loading="lazy"
        decoding="async"
        style={{
          position: 'absolute',
          top: imgPosition.top,
          left: imgPosition.left,
          width: imgPosition.width,
          height: imgPosition.height,
          maxWidth: classroomSizing ? '100%' : 'none',
          maxHeight: 'none',
          filter,
          ...softEdgeMaskStyle,
        }}
        alt=""
        onDragStart={(event) => event.preventDefault()}
      />
      {colorMask && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            backgroundColor: colorMask,
          }}
        />
      )}
    </>
  ) : null;

  return (
    <div
      className="base-element-image element-content"
      style={{
        position: 'absolute',
        top: `${top}px`,
        left: `${left}px`,
        width: `${width}px`,
        height: `${height}px`,
      }}
    >
      <div
        style={{
          width: '100%',
          height: '100%',
          transform: `rotate(${rotate}deg)`,
        }}
      >
        <div
          style={{
            position: 'relative',
            width: '100%',
            height: '100%',
            filter: shadowStyle ? `drop-shadow(${shadowStyle})` : '',
            transform: flipStyle,
          }}
        >
          <ImageOutline elementInfo={elementInfo} />

          <div
            style={{
              position: 'relative',
              width: '100%',
              height: '100%',
              overflow: 'hidden',
              clipPath: clipShape.style,
              pointerEvents: renderImage ? 'auto' : undefined,
            }}
          >
            {renderImage ? renderImage(elementInfo, src, defaultContent) : defaultContent}
          </div>
        </div>
      </div>
    </div>
  );
}

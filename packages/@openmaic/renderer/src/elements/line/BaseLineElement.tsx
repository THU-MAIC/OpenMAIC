'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { PPTLineElement } from '@openmaic/dsl';
import { getLineElementPath } from '../../utils/element';
import { useElementShadow } from '../shared/useElementShadow';
import { LinePointMarker } from './LinePointMarker';

export interface BaseLineElementProps {
  elementInfo: PPTLineElement;
  animate?: boolean;
}

const MIN_SVG_EXTENT = 24;
const DRAW_ANIMATION_MS = 600;
const DRAW_SETTLE_BUFFER_MS = 50;

function resolveLineDashArray(strokeWidth: number, style: PPTLineElement['style']): string {
  if (style === 'dashed') {
    return strokeWidth <= 8
      ? `${strokeWidth * 5} ${strokeWidth * 2.5}`
      : `${strokeWidth * 5} ${strokeWidth * 1.5}`;
  }
  if (style === 'dotted') {
    return strokeWidth <= 8
      ? `${strokeWidth * 1.8} ${strokeWidth * 1.6}`
      : `${strokeWidth * 1.5} ${strokeWidth * 1.2}`;
  }
  return '0 0';
}

export function BaseLineElement({ elementInfo, animate }: BaseLineElementProps) {
  const { id, left, top, start, end, width, style, color, points, shadow } = elementInfo;
  const { shadowStyle } = useElementShadow(shadow);
  const pathRef = useRef<SVGPathElement>(null);
  const [drawComplete, setDrawComplete] = useState(!animate);
  const instanceToken = useId().replaceAll(':', '');
  const markerPrefix = `${id}-${instanceToken}`;

  const svgWidth = useMemo(
    () => Math.max(MIN_SVG_EXTENT, Math.abs(start[0] - end[0])),
    [start, end],
  );
  const svgHeight = useMemo(
    () => Math.max(MIN_SVG_EXTENT, Math.abs(start[1] - end[1])),
    [start, end],
  );
  const dashArray = useMemo(() => resolveLineDashArray(width, style), [width, style]);
  const pathData = useMemo(() => getLineElementPath(elementInfo), [elementInfo]);

  useEffect(() => {
    if (!animate) return;
    const pathEl = pathRef.current;
    if (!pathEl) return;

    const totalLength = pathEl.getTotalLength();
    if (totalLength === 0) {
      const immediateTimer = setTimeout(() => setDrawComplete(true), 0);
      return () => clearTimeout(immediateTimer);
    }

    pathEl.style.strokeDasharray = `${totalLength}`;
    pathEl.style.strokeDashoffset = `${totalLength}`;
    pathEl.style.transition = 'none';
    pathEl.getBoundingClientRect();
    pathEl.style.transition = `stroke-dashoffset ${DRAW_ANIMATION_MS}ms ease-out`;
    pathEl.style.strokeDashoffset = '0';

    const finishTimer = setTimeout(() => {
      pathEl.style.transition = 'none';
      pathEl.style.strokeDasharray = '';
      pathEl.style.strokeDashoffset = '';
      setDrawComplete(true);
    }, DRAW_ANIMATION_MS + DRAW_SETTLE_BUFFER_MS);

    return () => clearTimeout(finishTimer);
  }, [animate]);

  const startPoint = points[0];
  const endPoint = points[1];

  return (
    <div
      className="base-element-line"
      style={{
        position: 'absolute',
        top: `${top}px`,
        left: `${left}px`,
      }}
    >
      <div
        className="element-content"
        style={{
          position: 'relative',
          width: '100%',
          height: '100%',
          filter: shadowStyle ? `drop-shadow(${shadowStyle})` : '',
        }}
      >
        <svg
          overflow="visible"
          width={svgWidth}
          height={svgHeight}
          style={{ transformOrigin: '0 0', overflow: 'visible' }}
        >
          <defs>
            {startPoint && (
              <LinePointMarker
                id={markerPrefix}
                position="start"
                type={startPoint}
                color={color}
                baseSize={width}
              />
            )}
            {endPoint && (
              <LinePointMarker
                id={markerPrefix}
                position="end"
                type={endPoint}
                color={color}
                baseSize={width}
              />
            )}
          </defs>
          <path
            ref={pathRef}
            d={pathData}
            stroke={color}
            strokeWidth={width}
            strokeDasharray={dashArray}
            fill="none"
            markerStart={
              drawComplete && startPoint ? `url(#${markerPrefix}-${startPoint}-start)` : ''
            }
            markerEnd={drawComplete && endPoint ? `url(#${markerPrefix}-${endPoint}-end)` : ''}
          />
        </svg>
      </div>
    </div>
  );
}

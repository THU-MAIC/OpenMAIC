'use client';

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { PPTLatexElement } from '@openmaic/dsl';
import { useOptionalSlideContext } from '../../context';

export interface BaseLatexElementProps {
  elementInfo: PPTLatexElement;
}

type LatexAlign = 'left' | 'center' | 'right';

const ALIGNMENT_STYLE: Record<
  LatexAlign,
  { justifyContent: 'flex-start' | 'center' | 'flex-end'; transformOrigin: string }
> = {
  left: { justifyContent: 'flex-start', transformOrigin: 'left center' },
  center: { justifyContent: 'center', transformOrigin: 'center center' },
  right: { justifyContent: 'flex-end', transformOrigin: 'right center' },
};

interface FittedKatexFormulaProps {
  html: string;
  width: number;
  height: number;
  align?: LatexAlign;
}

function FittedKatexFormula({ html, width, height, align = 'center' }: FittedKatexFormulaProps) {
  const classroomSizing = useOptionalSlideContext()?.classroomSizing;
  const formulaRef = useRef<HTMLDivElement>(null);

  // Measure the formula box and scale it to fit inside its container. Re-runs
  // after web fonts settle so KaTeX delimiter metrics (KaTeX_Size1..4) produce
  // an accurate scale once loaded.
  const applyFitScale = useCallback(() => {
    const node = formulaRef.current;
    if (!node) return;

    const naturalWidth = node.scrollWidth;
    const naturalHeight = node.scrollHeight;
    if (naturalWidth <= 0 || naturalHeight <= 0) return;

    const ratio = Math.min(width / naturalWidth, height / naturalHeight);
    const scale = classroomSizing ? ratio : Math.min(ratio, 1);
    node.style.transform = `scale(${scale})`;
  }, [width, height, classroomSizing]);

  useLayoutEffect(() => {
    applyFitScale();
  }, [applyFitScale, html]);

  useEffect(() => {
    const fontSet = typeof document !== 'undefined' ? document.fonts : undefined;
    if (!fontSet) return;

    let cancelled = false;
    void fontSet.ready.then(() => {
      if (!cancelled) applyFitScale();
    });

    const handleLoadingDone = () => applyFitScale();
    fontSet.addEventListener?.('loadingdone', handleLoadingDone);

    return () => {
      cancelled = true;
      fontSet.removeEventListener?.('loadingdone', handleLoadingDone);
    };
  }, [applyFitScale, html]);

  const { justifyContent, transformOrigin } = ALIGNMENT_STYLE[align];

  return (
    <div
      style={{
        width,
        height,
        overflow: 'hidden',
        display: 'flex',
        alignItems: 'center',
        justifyContent,
      }}
    >
      <div
        ref={formulaRef}
        className="slide-renderer-prose"
        style={{
          transformOrigin,
          transform: 'scale(1)',
          whiteSpace: 'nowrap',
        }}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </div>
  );
}

export function BaseLatexElement({ elementInfo }: BaseLatexElementProps) {
  const { left, top, width, height, rotate, color, html, align, path, viewBox, strokeWidth } =
    elementInfo;

  return (
    <div
      className="base-element-latex"
      style={{
        position: 'absolute',
        top: `${top}px`,
        left: `${left}px`,
        width: `${width}px`,
        height: `${height}px`,
      }}
    >
      <div
        className="rotate-wrapper"
        style={{
          width: '100%',
          height: '100%',
          transform: `rotate(${rotate}deg)`,
        }}
      >
        <div
          className="element-content"
          style={{
            position: 'relative',
            width: '100%',
            height: '100%',
            ...(color ? { color } : {}),
          }}
        >
          {html ? (
            <FittedKatexFormula html={html} width={width} height={height} align={align} />
          ) : path && viewBox ? (
            <svg
              overflow="visible"
              width={width}
              height={height}
              stroke={color}
              strokeWidth={strokeWidth}
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{ transformOrigin: '0 0', overflow: 'visible' }}
            >
              <g
                transform={`scale(${width / viewBox[0]}, ${
                  height / viewBox[1]
                }) translate(0,0) matrix(1,0,0,1,0,0)`}
              >
                <path d={path} />
              </g>
            </svg>
          ) : null}
        </div>
      </div>
    </div>
  );
}

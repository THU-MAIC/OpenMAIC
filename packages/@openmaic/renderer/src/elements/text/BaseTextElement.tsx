'use client';

import { useRef, type CSSProperties, type ReactNode } from 'react';
import type { PPTTextElement } from '@openmaic/dsl';
import { useOptionalSlideContext } from '../../context';
import { useInlineMath, useInnerHtml } from '../../utils/inlineMath';
import { preservesPlainTextLineBreaks } from '../../utils/richText';
import { ElementOutline } from '../shared/ElementOutline';
import { hasTextInsets } from '../shared/hasTextInsets';
import { useElementShadow } from '../shared/useElementShadow';

export interface BaseTextElementProps {
  elementInfo: PPTTextElement;
  target?: string;
  renderContent?: (element: PPTTextElement, defaultContent: ReactNode) => ReactNode;
  /** Keep a recovered shape label container sized for an absolute-positioned editor. */
  fillHeight?: boolean;
}

function resolveVerticalJustify(
  vAlign: PPTTextElement['vAlign'],
  usesClassroomSizing: boolean,
): CSSProperties['justifyContent'] {
  const effectiveAlign = usesClassroomSizing ? 'top' : (vAlign ?? 'top');
  if (effectiveAlign === 'middle') return 'center';
  if (effectiveAlign === 'bottom') return 'flex-end';
  return 'flex-start';
}

function resolveOuterPadding(content: string, usesClassroomSizing: boolean): string | number {
  if (!hasTextInsets(content)) {
    return '10px';
  }
  return usesClassroomSizing ? '10px 0' : 0;
}

export function BaseTextElement({
  elementInfo,
  target,
  renderContent,
  fillHeight = false,
}: BaseTextElementProps) {
  const {
    left,
    top,
    width,
    height,
    rotate,
    content,
    fill,
    opacity,
    outline,
    shadow,
    vAlign,
    vertical,
    lineHeight,
    wordSpace,
    paragraphSpace,
    defaultColor,
    defaultFontName,
  } = elementInfo;

  const { shadowStyle } = useElementShadow(shadow);
  const proseRef = useRef<HTMLDivElement>(null);
  const innerHtml = useInnerHtml(content);
  useInlineMath(proseRef, content);

  const usesClassroomSizing = Boolean(useOptionalSlideContext()?.classroomSizing) && !fillHeight;
  const padding = resolveOuterPadding(content, usesClassroomSizing);
  const justifyContent = resolveVerticalJustify(vAlign, usesClassroomSizing);

  const defaultContent = (
    <div
      ref={proseRef}
      data-inline-math-root=""
      className="text ProseMirror-static"
      style={{
        position: 'relative',
        pointerEvents: target === 'thumbnail' ? 'none' : undefined,
        whiteSpace: preservesPlainTextLineBreaks(content) ? 'pre-line' : undefined,
      }}
      dangerouslySetInnerHTML={innerHtml}
    />
  );

  const contentStyle: CSSProperties = {
    position: 'relative',
    boxSizing: 'border-box',
    padding,
    overflowWrap: 'break-word',
    width: vertical ? 'auto' : '100%',
    height: vertical || fillHeight ? '100%' : 'auto',
    display: fillHeight ? 'flex' : undefined,
    flexDirection: fillHeight ? 'column' : undefined,
    justifyContent: fillHeight ? justifyContent : undefined,
    textShadow: shadowStyle,
    lineHeight,
    letterSpacing: wordSpace !== undefined ? `${wordSpace}px` : undefined,
    color: defaultColor,
    fontFamily: defaultFontName,
    writingMode: vertical ? 'vertical-rl' : 'horizontal-tb',
    ...(paragraphSpace !== undefined
      ? ({ '--paragraphSpace': `${paragraphSpace}px` } as CSSProperties)
      : null),
  };

  return (
    <div
      className="base-element-text"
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
          backgroundColor: fill,
          opacity,
          display: 'flex',
          flexDirection: 'column',
          justifyContent,
        }}
      >
        <div className="element-content slide-renderer-prose" style={contentStyle}>
          <ElementOutline width={width} height={height} outline={outline} />
          {renderContent?.(elementInfo, defaultContent) ?? defaultContent}
        </div>
      </div>
    </div>
  );
}

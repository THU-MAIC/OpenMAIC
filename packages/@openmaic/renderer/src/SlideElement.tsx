'use client';

import { memo, useMemo, type MouseEvent, type ReactNode } from 'react';
import {
  ElementTypes,
  type PPTElement,
  type PPTElementLink,
  type PPTImageElement,
  type PPTAudioElement,
  type PPTShapeElement,
  type PPTTableElement,
  type PPTTextElement,
  type PPTVideoElement,
  type SlideTheme,
} from '@openmaic/dsl';

import { BaseImageElement } from './elements/image/BaseImageElement';
import { BaseTextElement } from './elements/text/BaseTextElement';
import { BaseShapeElement } from './elements/shape/BaseShapeElement';
import { BaseLineElement } from './elements/line/BaseLineElement';
import { BaseChartElement } from './elements/chart/BaseChartElement';
import { BaseLatexElement } from './elements/latex/BaseLatexElement';
import { BaseTableElement } from './elements/table/BaseTableElement';
import { BaseVideoElement } from './elements/video/BaseVideoElement';
import { BaseAudioElement } from './elements/audio/BaseAudioElement';
import { BaseCodeElement } from './elements/code/BaseCodeElement';

const DEFAULT_THEME = {
  fontColor: '#333333',
  fontName: 'Microsoft YaHei',
} as const;

export interface SlideElementProps {
  elementInfo: PPTElement;
  elementIndex: number;
  theme?: Pick<SlideTheme, 'fontColor' | 'fontName'>;
  animate?: boolean;
  renderImage?: (
    element: PPTImageElement,
    resolvedSrc: string,
    defaultContent: ReactNode,
  ) => ReactNode;
  renderVideo?: (element: PPTVideoElement) => ReactNode;
  renderText?: (element: PPTTextElement, defaultContent: ReactNode) => ReactNode;
  renderShapeLabel?: (element: PPTShapeElement, defaultContent: ReactNode) => ReactNode;
  renderTable?: (element: PPTTableElement, defaultContent: ReactNode) => ReactNode;
  videoInteractive?: boolean;
  onElementClick?: (element: PPTElement, event: React.MouseEvent) => void;
  /** Makes the link of the element, and those within its text, work. */
  onLinkClick?: (link: PPTElementLink) => void;
  /** Prefix used for the root div id — must match SpotlightOverlay's `elementIdPrefix`. */
  idPrefix?: string;
  /** Compositor-only offset used by the editing surface during a move gesture. */
  dragOffset?: { x: number; y: number };
  /**
   * Let the viewer select and copy the element's text with the pointer. The
   * element takes pointer input, and a code block stops drag-scrolling.
   */
  selectable?: boolean;
}

type SlideElementContentProps = Pick<
  SlideElementProps,
  | 'elementInfo'
  | 'animate'
  | 'renderImage'
  | 'renderVideo'
  | 'renderText'
  | 'renderShapeLabel'
  | 'renderTable'
  | 'videoInteractive'
  | 'selectable'
>;

const SlideElementContent = memo(function SlideElementContent({
  elementInfo,
  animate,
  renderImage,
  renderVideo,
  renderText,
  renderShapeLabel,
  renderTable,
  videoInteractive,
  selectable,
}: SlideElementContentProps) {
  const Component = useMemo(() => {
    switch (elementInfo.type) {
      case ElementTypes.IMAGE:
        return 'image';
      case ElementTypes.TEXT:
        return 'text';
      case ElementTypes.SHAPE:
        return 'shape';
      case ElementTypes.LINE:
        return 'line';
      case ElementTypes.CHART:
        return 'chart';
      case ElementTypes.LATEX:
        return 'latex';
      case ElementTypes.TABLE:
        return 'table';
      case ElementTypes.VIDEO:
        return 'video';
      case ElementTypes.AUDIO:
        return 'audio';
      case ElementTypes.CODE:
        return 'code';
      default:
        return null;
    }
  }, [elementInfo.type]);

  if (!Component) return null;

  return (
    <>
      {Component === 'text' && elementInfo.type === 'text' && (
        <BaseTextElement elementInfo={elementInfo} renderContent={renderText} />
      )}
      {Component === 'shape' && elementInfo.type === 'shape' && (
        <BaseShapeElement elementInfo={elementInfo} renderLabel={renderShapeLabel} />
      )}
      {Component === 'image' && elementInfo.type === 'image' && (
        <BaseImageElement elementInfo={elementInfo} renderImage={renderImage} />
      )}
      {Component === 'line' && elementInfo.type === 'line' && (
        <BaseLineElement elementInfo={elementInfo} animate={animate} />
      )}
      {Component === 'chart' && elementInfo.type === 'chart' && (
        <BaseChartElement elementInfo={elementInfo} />
      )}
      {Component === 'latex' && elementInfo.type === 'latex' && (
        <BaseLatexElement elementInfo={elementInfo} />
      )}
      {Component === 'table' && elementInfo.type === 'table' && (
        <BaseTableElement elementInfo={elementInfo} renderContent={renderTable} />
      )}
      {Component === 'video' && elementInfo.type === 'video' && (
        <BaseVideoElement
          elementInfo={elementInfo}
          renderVideo={renderVideo}
          interactive={videoInteractive}
        />
      )}
      {Component === 'audio' && elementInfo.type === 'audio' && (
        <BaseAudioElement elementInfo={elementInfo as PPTAudioElement} />
      )}
      {Component === 'code' && elementInfo.type === 'code' && (
        <BaseCodeElement elementInfo={elementInfo} animate={animate} selectable={selectable} />
      )}
    </>
  );
});

/** The link a click within an element is on: one in its text first, then the element's own. */
function clickedLink(element: PPTElement, target: EventTarget): PPTElementLink | undefined {
  const href = (target as Element).closest('a[href]')?.getAttribute('href');
  if (!href) return element.link;
  return href.startsWith('#slide-')
    ? { type: 'slide', target: href.slice('#slide-'.length) }
    : { type: 'web', target: href };
}

export const SlideElement = memo(function SlideElement({
  elementInfo,
  elementIndex,
  theme,
  animate,
  renderImage,
  renderVideo,
  renderText,
  renderShapeLabel,
  renderTable,
  videoInteractive,
  onElementClick,
  onLinkClick,
  idPrefix = 'slide-element-',
  dragOffset,
  selectable,
}: SlideElementProps) {
  const fontColor = theme?.fontColor ?? DEFAULT_THEME.fontColor;
  const fontName = theme?.fontName ?? DEFAULT_THEME.fontName;
  const linked = !!onLinkClick && !!elementInfo.link;

  const handleClick = (event: MouseEvent) => {
    onElementClick?.(elementInfo, event);
    const link = onLinkClick && clickedLink(elementInfo, event.target);
    if (!link) return;
    event.preventDefault();
    event.stopPropagation();
    onLinkClick(link);
  };

  return (
    <div
      className="slide-element"
      id={`${idPrefix}${elementInfo.id}`}
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: elementIndex,
        color: fontColor,
        fontFamily: fontName,
        pointerEvents: 'none',
      }}
      data-links={onLinkClick ? '' : undefined}
      onClick={onElementClick || onLinkClick ? handleClick : undefined}
    >
      <div
        className="slide-element-hit-target"
        role={linked ? 'link' : undefined}
        tabIndex={linked ? 0 : undefined}
        onKeyDown={
          linked
            ? (e) => {
                if (e.key === 'Enter' && e.target === e.currentTarget)
                  onLinkClick(elementInfo.link!);
              }
            : undefined
        }
        style={{
          pointerEvents: onElementClick || linked || selectable ? 'auto' : undefined,
          cursor: linked ? 'pointer' : undefined,
          transform: dragOffset
            ? `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)`
            : undefined,
          willChange: dragOffset ? 'transform' : undefined,
        }}
      >
        <SlideElementContent
          elementInfo={elementInfo}
          animate={animate}
          renderImage={renderImage}
          renderVideo={renderVideo}
          renderText={renderText}
          renderShapeLabel={renderShapeLabel}
          renderTable={renderTable}
          videoInteractive={videoInteractive}
          selectable={selectable}
        />
      </div>
    </div>
  );
});

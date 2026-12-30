export { SlideCanvas, type SlideCanvasProps } from './SlideCanvas';
export { SlideElement, type SlideElementProps } from './SlideElement';
export {
  SlideRendererProvider,
  useSlideContext,
  useOptionalSlideContext,
  type SlideContextValue,
  type SlideRendererProviderProps,
} from './context';

export {
  HighlightOverlay,
  SpotlightOverlay,
  LaserOverlay,
  ZoomWrapper,
  type HighlightOverlayProps,
  type SpotlightOverlayProps,
  type LaserOverlayProps,
  type ZoomWrapperProps,
} from './effects';

export { useSlideBackgroundStyle } from './hooks/useSlideBackgroundStyle';
export {
  useViewportSize,
  type ViewportStyles,
  type UseViewportSizeOptions,
  type UseViewportSizeResult,
} from './hooks/useViewportSize';

export {
  findElementGeometry,
  findNearestCorner,
  getElementPercentageGeometry,
  type PercentageGeometry,
} from './utils/geometry';
export { measureSpotlightRect } from './utils/spotlight-rect';
export { cn } from './utils/cn';
export { getElementRange, getLineElementPath, getTableSubThemeColor } from './utils/element';
export { SLIDE_RENDERER_STYLES, createTextProseStyles } from './styles';
export {
  INLINE_MATH_ATTRIBUTE,
  INLINE_MATH_ROOT_ATTRIBUTE,
  MAX_INLINE_MATH_SOURCE,
  completeInlineMath,
  renderInlineMath,
  useInlineMath,
  useInnerHtml,
  useInnerHtmlGrid,
} from './utils/inlineMath';

export * from './types';
export { measureClassroomText, measureClassroomTextMetrics, type TextLayout } from './measureText';

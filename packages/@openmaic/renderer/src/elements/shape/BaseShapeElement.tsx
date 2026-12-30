'use client';

import { useMemo, useRef, type CSSProperties, type ReactNode } from 'react';
import type { PPTShapeElement, ShapeText } from '@openmaic/dsl';
import {
  RENDER_PATH_LIMITS,
  shapeToTextFallback,
  validateShapeGeometry,
  type PathValidation,
} from '@openmaic/geometry';
import { useInlineMath, useInnerHtml } from '../../utils/inlineMath';
import { preservesPlainTextLineBreaks } from '../../utils/richText';
import { hasTextInsets } from '../shared/hasTextInsets';
import { useElementFill } from '../shared/useElementFill';
import { useElementFlip } from '../shared/useElementFlip';
import { useElementOutline } from '../shared/useElementOutline';
import { useElementShadow } from '../shared/useElementShadow';
import { BaseTextElement } from '../text/BaseTextElement';
import { GradientDefs } from './GradientDefs';
import { PatternDefs } from './PatternDefs';

export interface BaseShapeElementProps {
  elementInfo: PPTShapeElement;
  /** Replace the static shape label with editor content. */
  renderLabel?: (element: PPTShapeElement, defaultContent: ReactNode) => ReactNode;
}

const DEFAULT_SHAPE_TEXT: ShapeText = {
  content: '',
  align: 'middle',
  defaultFontName: 'Microsoft YaHei',
  defaultColor: '#333333',
};

const MAX_OVERFLOW_PAD = 4000;

type ValidPathGeometry = Extract<PathValidation, { ok: true }>;

interface ShapeSvgViewport {
  scaleX: number;
  scaleY: number;
  padLeft: number;
  padTop: number;
  svgWidth: number;
  svgHeight: number;
}

/**
 * Expand the SVG viewport to cover paths that bulge beyond the element box
 * (such as curved connectors) so rasterizers with viewport clipping keep the
 * full geometry visible without shifting its rendered position.
 */
function computeSvgViewport(
  width: number,
  height: number,
  viewBox: [number, number],
  bounds: ValidPathGeometry['bounds'],
): ShapeSvgViewport {
  const scaleX = width / viewBox[0];
  const scaleY = height / viewBox[1];

  if (!bounds) {
    return {
      scaleX,
      scaleY,
      padLeft: 0,
      padTop: 0,
      svgWidth: width,
      svgHeight: height,
    };
  }

  const padLeft = Math.min(MAX_OVERFLOW_PAD, Math.max(0, -bounds.minX * scaleX));
  const padTop = Math.min(MAX_OVERFLOW_PAD, Math.max(0, -bounds.minY * scaleY));
  const padRight = Math.min(MAX_OVERFLOW_PAD, Math.max(0, bounds.maxX * scaleX - width));
  const padBottom = Math.min(MAX_OVERFLOW_PAD, Math.max(0, bounds.maxY * scaleY - height));

  return {
    scaleX,
    scaleY,
    padLeft,
    padTop,
    svgWidth: width + padLeft + padRight,
    svgHeight: height + padTop + padBottom,
  };
}

function mapVerticalAlignment(align: ShapeText['align']): CSSProperties['justifyContent'] {
  if (align === 'top') return 'flex-start';
  if (align === 'bottom') return 'flex-end';
  return 'center';
}

export function BaseShapeElement({ elementInfo, renderLabel }: BaseShapeElementProps) {
  const geometry = useMemo(
    () =>
      validateShapeGeometry(
        {
          path: elementInfo.path,
          viewBox: elementInfo.viewBox,
          width: elementInfo.width,
          height: elementInfo.height,
        },
        RENDER_PATH_LIMITS,
      ),
    [elementInfo.path, elementInfo.viewBox, elementInfo.width, elementInfo.height],
  );

  if (!geometry.ok) {
    const fallback = shapeToTextFallback(elementInfo);
    if (!fallback) return null;

    return (
      <div data-shape-geometry-error={geometry.error.code}>
        <BaseTextElement
          elementInfo={fallback}
          fillHeight={Boolean(renderLabel)}
          renderContent={
            renderLabel ? (_text, content) => renderLabel(elementInfo, content) : undefined
          }
        />
      </div>
    );
  }

  return (
    <RenderedShapeElement elementInfo={elementInfo} renderLabel={renderLabel} geometry={geometry} />
  );
}

function RenderedShapeElement({
  elementInfo,
  renderLabel,
  geometry,
}: BaseShapeElementProps & { geometry: ValidPathGeometry }) {
  const { id, left, top, width, height, rotate, opacity, path, viewBox, pattern, gradient } =
    elementInfo;

  const { fill } = useElementFill(elementInfo, 'base');
  const { outlineWidth, outlineColor, strokeDashArray } = useElementOutline(elementInfo.outline);
  const { shadowStyle } = useElementShadow(elementInfo.shadow);
  const { flipStyle } = useElementFlip(elementInfo.flipH, elementInfo.flipV);

  const label = elementInfo.text ?? DEFAULT_SHAPE_TEXT;
  const proseRef = useRef<HTMLDivElement>(null);
  const innerHtml = useInnerHtml(label.content);
  useInlineMath(proseRef, label.content);

  const viewport = computeSvgViewport(width, height, viewBox, geometry.bounds);

  const proseStyle: CSSProperties = {
    // Custom property consumed by slide prose paragraph spacing rules.
    ...({
      '--paragraphSpace': `${label.paragraphSpace === undefined ? 5 : label.paragraphSpace}px`,
    } as CSSProperties),
    whiteSpace: preservesPlainTextLineBreaks(label.content) ? 'pre-line' : undefined,
  };

  const defaultLabel = (
    <div
      className="shape-text"
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: mapVerticalAlignment(label.align),
        overflowWrap: 'break-word',
        boxSizing: 'border-box',
        padding: hasTextInsets(label.content) ? 0 : 10,
        lineHeight: label.lineHeight ?? 1.625,
        letterSpacing: `${label.wordSpace || 0}px`,
        // Counter-flip the label against the flipped content container so text
        // glyphs remain upright when the shape path is mirrored.
        transform: flipStyle,
      }}
    >
      <div
        ref={proseRef}
        data-inline-math-root=""
        className="ProseMirror-static slide-renderer-prose"
        style={proseStyle}
        dangerouslySetInnerHTML={innerHtml}
      />
    </div>
  );

  return (
    <div
      className="base-element-shape"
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
            opacity,
            filter: shadowStyle ? `drop-shadow(${shadowStyle})` : '',
            transform: flipStyle,
            color: label.defaultColor,
            fontFamily: label.defaultFontName,
          }}
        >
          <svg
            overflow="visible"
            width={viewport.svgWidth}
            height={viewport.svgHeight}
            style={{
              position: 'absolute',
              left: -viewport.padLeft,
              top: -viewport.padTop,
              transformOrigin: '0 0',
              overflow: 'visible',
              display: 'block',
            }}
          >
            <defs>
              {pattern && <PatternDefs id={`base-pattern-${id}`} src={pattern} />}
              {gradient && (
                <GradientDefs
                  id={`base-gradient-${id}`}
                  type={gradient.type}
                  colors={gradient.colors}
                  rotate={gradient.rotate}
                />
              )}
            </defs>
            <g
              transform={`translate(${viewport.padLeft},${viewport.padTop}) scale(${viewport.scaleX}, ${viewport.scaleY})`}
            >
              <path
                vectorEffect="non-scaling-stroke"
                strokeLinecap="butt"
                strokeMiterlimit="8"
                d={path}
                fill={fill}
                stroke={outlineColor}
                strokeWidth={outlineWidth}
                strokeDasharray={strokeDashArray}
              />
            </g>
          </svg>

          {renderLabel ? renderLabel(elementInfo, defaultLabel) : defaultLabel}
        </div>
      </div>
    </div>
  );
}

'use client';

import type { PPTChartElement } from '@openmaic/dsl';
import { ElementOutline } from '../shared/ElementOutline';
import { Chart } from './Chart';

export interface BaseChartElementProps {
  elementInfo: PPTChartElement;
  target?: string;
}

export function BaseChartElement({ elementInfo, target }: BaseChartElementProps) {
  const {
    left,
    top,
    width,
    height,
    rotate,
    fill,
    outline,
    chartType,
    data,
    themeColors,
    textColor,
    lineColor,
    options,
    importedStyle,
  } = elementInfo;

  return (
    <div
      className="base-element-chart"
      style={{
        position: 'absolute',
        left: `${left}px`,
        top: `${top}px`,
        width: `${width}px`,
        height: `${height}px`,
        pointerEvents: target === 'thumbnail' ? 'none' : undefined,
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
            width: '100%',
            height: '100%',
            backgroundColor: fill,
          }}
        >
          <ElementOutline width={width} height={height} outline={outline} />
          <Chart
            width={width}
            height={height}
            type={chartType}
            data={data}
            themeColors={themeColors}
            textColor={textColor}
            lineColor={lineColor}
            options={options}
            importedStyle={importedStyle}
          />
        </div>
      </div>
    </div>
  );
}

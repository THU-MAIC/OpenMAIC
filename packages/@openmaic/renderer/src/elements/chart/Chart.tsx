'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import tinycolor from 'tinycolor2';
import type { ECharts } from 'echarts/core';
import type { ChartData, ChartOptions, ChartType, ImportedChartStyle } from '@openmaic/dsl';
import { getChartOption } from './chartOption';
import { loadChartRuntime } from './chartRuntime';
import { isWebKitEngine, repaintClipPaths } from './clipRepaint';

const MIN_PALETTE_SIZE = 10;

interface ChartProps {
  width: number;
  height: number;
  type: ChartType;
  data: ChartData;
  themeColors: string[];
  textColor?: string;
  lineColor?: string;
  options?: ChartOptions;
  importedStyle?: ImportedChartStyle;
}

type ChartStatus = 'loading' | 'ready' | 'error';

/**
 * Expand a short theme palette to at least 10 colors using analogous hues
 * derived from the last authored swatch.
 */
function expandThemePalette(rawColors: string[]): string[] {
  if (rawColors.length >= MIN_PALETTE_SIZE) {
    return rawColors;
  }
  if (rawColors.length === 0) {
    return [];
  }
  if (rawColors.length === 1) {
    return tinycolor(rawColors[0])
      .analogous(MIN_PALETTE_SIZE)
      .map((swatch) => swatch.toRgbString());
  }
  const baseCount = rawColors.length;
  const generated = tinycolor(rawColors[baseCount - 1])
    .analogous(MIN_PALETTE_SIZE + 1 - baseCount)
    .map((swatch) => swatch.toRgbString());
  return [...rawColors.slice(0, baseCount - 1), ...generated];
}

export function Chart({
  width: _width,
  height: _height,
  type,
  data,
  themeColors: rawThemeColors,
  textColor,
  lineColor,
  options,
  importedStyle,
}: ChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<ECharts | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const applyOptionRef = useRef<() => void>(() => undefined);
  const [status, setStatus] = useState<ChartStatus>('loading');

  const palette = useMemo(() => expandThemePalette(rawThemeColors), [rawThemeColors]);

  const applyOption = useCallback(() => {
    const instance = instanceRef.current;
    if (!instance) return;

    const option = getChartOption({
      type,
      data,
      themeColors: palette,
      textColor,
      lineColor,
      lineSmooth: Boolean(options?.lineSmooth),
      stack: Boolean(options?.stack),
      percentStack: Boolean(options?.percentStack),
      importedStyle,
    });

    if (option) {
      instance.setOption(option, true);
    }
  }, [type, data, palette, textColor, lineColor, options, importedStyle]);

  useEffect(() => {
    applyOptionRef.current = applyOption;
  }, [applyOption]);

  useEffect(() => {
    let active = true;

    void loadChartRuntime()
      .then((echarts) => {
        const host = containerRef.current;
        if (!active || !host) return;

        const instance = echarts.init(host, null, { renderer: 'svg' });
        instanceRef.current = instance;

        if (isWebKitEngine(globalThis.navigator?.userAgent)) {
          // WebKit requires a clip-path attribute refresh after each rendered
          // frame so animated SVG clips reveal line and area series reliably.
          instance.on('rendered', () => repaintClipPaths(host));
        }

        setStatus('ready');
        applyOptionRef.current();

        const observer = new ResizeObserver(() => {
          instanceRef.current?.resize();
        });
        observer.observe(host);
        observerRef.current = observer;
      })
      .catch(() => {
        if (active) setStatus('error');
      });

    return () => {
      active = false;
      observerRef.current?.disconnect();
      observerRef.current = null;
      instanceRef.current?.dispose();
      instanceRef.current = null;
    };
  }, []);

  useEffect(() => {
    applyOption();
  }, [applyOption]);

  return (
    <div
      ref={containerRef}
      className="chart"
      data-chart-state={status}
      aria-busy={status === 'loading'}
      style={{ width: '100%', height: '100%' }}
    />
  );
}

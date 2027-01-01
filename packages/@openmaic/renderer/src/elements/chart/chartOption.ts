import type { ComposeOption } from 'echarts/core';
import type { GridComponentOption } from 'echarts/components';
import type {
  BarSeriesOption,
  LineSeriesOption,
  PictorialBarSeriesOption,
  PieSeriesOption,
  RadarSeriesOption,
  ScatterSeriesOption,
} from 'echarts/charts';
import type { ChartData, ChartType, ImportedChartAxis, ImportedChartStyle } from '@openmaic/dsl';

type EChartOption = ComposeOption<
  | PictorialBarSeriesOption
  | BarSeriesOption
  | LineSeriesOption
  | PieSeriesOption
  | ScatterSeriesOption
  | RadarSeriesOption
  | GridComponentOption
>;

export interface ChartOptionPayload {
  type: ChartType;
  data: ChartData;
  themeColors: string[];
  textColor?: string;
  lineColor?: string;
  lineSmooth?: boolean;
  stack?: boolean;
  percentStack?: boolean;
  importedStyle?: ImportedChartStyle;
}

const DEFAULT_AXIS_COLOR = '#333333';
const DEFAULT_GRIDLINE_COLOR = '#e0e6f1';
const PERCENT_FORMAT_RE = /^0(?:\.0+)?%$/;
const PERCENT_STACK_TYPES: ReadonlySet<ChartType> = new Set(['bar', 'column', 'line', 'area']);

interface ChartSharedContext {
  data: ChartData;
  plotSeries: number[][];
  themeColors: string[];
  textColor?: string;
  textStyle: { color?: string };
  axisLine: { lineStyle: { color: string } } | undefined;
  axisLabel: { show: boolean; color: string };
  categoryAxisLabel: { show: boolean; color: string; interval: 0 | 'auto' };
  horizontalEndpointAlignment: {
    alignMinLabel?: 'left';
    alignMaxLabel?: 'right';
  };
  splitLine: { lineStyle?: { color: string } };
  legend: { top: 'bottom'; textStyle: { color?: string } } | undefined;
  cartesianLegend:
    | { type: 'scroll'; bottom: number; left: string; right: string; textStyle: { color?: string } }
    | undefined;
  grid: GridComponentOption;
  normalize: boolean;
  rawLabelOption: (seriesIndex: number) => {
    formatter?: (params: { dataIndex: number }) => string;
  };
}

/**
 * Wrap an image href in a square SVG container with explicit non-uniform scaling
 * so ECharts pictorial bars stretch image fills across arbitrary bar dimensions.
 */
function createStretchedPictureSymbol(src: string): string {
  const safeHref = src.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const markup =
    `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400">` +
    `<image href="${safeHref}" x="0" y="0" width="400" height="400" preserveAspectRatio="none"/>` +
    `</svg>`;
  return `image://data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
}

function isPercentageNumberFormat(numberFormat: string | undefined): boolean {
  return PERCENT_FORMAT_RE.test(numberFormat ?? '');
}

function formatPercentageValue(value: number | string, numberFormat: string): string {
  const decimalSegment = numberFormat.split('.')[1]?.split('%')[0] ?? '';
  return `${(Number(value) * 100).toFixed(decimalSegment.length)}%`;
}

function computeNormalizedSeries(series: number[][]): number[][] {
  const maxLength = series.reduce((acc, row) => Math.max(acc, row.length), 0);
  const columnTotals = Array.from({ length: maxLength }, (_, colIdx) =>
    series.reduce((sum, row) => sum + Math.abs(row[colIdx] ?? 0), 0),
  );
  return series.map((row) =>
    row.map((value, colIdx) => (columnTotals[colIdx] ? value / columnTotals[colIdx] : 0)),
  );
}

function buildCartesianGrid(
  type: ChartType,
  importedStyle: ImportedChartStyle | undefined,
  hasCartesianLegend: boolean,
): GridComponentOption {
  const plotArea = importedStyle?.plotArea;
  if (plotArea) {
    return {
      left: `${plotArea.x * 100}%`,
      top: `${plotArea.y * 100}%`,
      width: `${plotArea.w * 100}%`,
      height: `${plotArea.h * 100}%`,
      containLabel: false,
      outerBoundsMode: 'none',
    };
  }

  return {
    left: '4%',
    right: '4%',
    top: type === 'line' || type === 'area' ? 22 : '8%',
    bottom: hasCartesianLegend && type !== 'scatter' ? 26 : '12%',
    containLabel: true,
  };
}

function buildBarAxisOptions(
  axisStyle: ImportedChartAxis | undefined,
  isCategory: boolean,
  ctx: ChartSharedContext,
) {
  const baseLabel = isCategory ? ctx.categoryAxisLabel : ctx.axisLabel;
  const percentFormat =
    !isCategory && isPercentageNumberFormat(axisStyle?.numberFormat)
      ? axisStyle!.numberFormat!
      : undefined;

  const mergedLabel = {
    ...baseLabel,
    ...(percentFormat
      ? { formatter: (value: number | string) => formatPercentageValue(value, percentFormat) }
      : {}),
    ...(axisStyle?.labelVisible !== undefined ? { show: axisStyle.labelVisible } : {}),
    ...(axisStyle?.labelColor ? { color: axisStyle.labelColor } : {}),
    ...(axisStyle?.labelFontSize !== undefined ? { fontSize: axisStyle.labelFontSize } : {}),
    ...(axisStyle?.labelBold !== undefined
      ? { fontWeight: axisStyle.labelBold ? ('bold' as const) : ('normal' as const) }
      : {}),
  };

  const resolvedAxisLine = axisStyle
    ? {
        show: axisStyle.lineVisible ?? true,
        lineStyle: { color: axisStyle.lineColor ?? ctx.textColor ?? DEFAULT_AXIS_COLOR },
      }
    : ctx.axisLine;

  const resolvedSplitLine =
    axisStyle?.gridlines !== undefined
      ? {
          show: axisStyle.gridlines,
          lineStyle: { color: axisStyle.gridlineColor ?? DEFAULT_GRIDLINE_COLOR },
        }
      : isCategory
        ? undefined
        : ctx.splitLine;

  const majorUnit = axisStyle?.majorUnit;
  const hasPositiveUnit = typeof majorUnit === 'number' && majorUnit > 0;

  return {
    ...(axisStyle?.show !== undefined ? { show: axisStyle.show } : {}),
    axisLine: resolvedAxisLine,
    axisLabel: mergedLabel,
    splitLine: resolvedSplitLine,
    ...(isCategory
      ? {}
      : {
          min:
            axisStyle?.min ??
            (hasPositiveUnit
              ? ({ min }: { min: number }) => Math.floor(Math.min(0, min) / majorUnit) * majorUnit
              : undefined),
          max:
            axisStyle?.max ??
            (hasPositiveUnit
              ? ({ max }: { max: number }) => Math.ceil(Math.max(0, max) / majorUnit) * majorUnit
              : undefined),
          interval: majorUnit,
        }),
  };
}

function buildBarOrColumnOption(
  type: 'bar' | 'column',
  ctx: ChartSharedContext,
  stack: boolean | undefined,
  importedStyle: ImportedChartStyle | undefined,
): EChartOption {
  const importedSeries = importedStyle?.series ?? [];
  const usePictorialLayout =
    !stack && importedSeries.some((entry) => Object.keys(entry.pointImages ?? {}).length > 0);

  const categoryAxis = {
    type: 'category' as const,
    data: ctx.data.labels,
    ...buildBarAxisOptions(importedStyle?.categoryAxis, true, ctx),
  };
  const valueAxis = {
    type: 'value' as const,
    ...buildBarAxisOptions(importedStyle?.valueAxis, false, ctx),
  };

  // Add one automatic tick above the peak for percentage pictorial charts when
  // no explicit maximum or major unit was authored.
  if (
    usePictorialLayout &&
    valueAxis.max === undefined &&
    !importedStyle?.valueAxis?.majorUnit &&
    isPercentageNumberFormat(importedStyle?.valueAxis?.numberFormat)
  ) {
    valueAxis.max = ({ max }: { max: number }) => {
      if (max <= 0) return 0;
      const magnitude = 10 ** Math.floor(Math.log10(max / 6));
      const unit = [1, 2, 5, 10].find((factor) => factor * magnitude >= max / 6)! * magnitude;
      return (Math.floor(max / unit + 1e-9) + 1) * unit;
    };
  }

  const defaultCornerRadius: [number, number, number, number] =
    type === 'bar' ? [2, 2, 0, 0] : [0, 2, 2, 0];

  const series = ctx.plotSeries.map((values, seriesIdx) => {
    const seriesStyle = importedSeries[seriesIdx];
    const fallbackColor = ctx.themeColors[seriesIdx % ctx.themeColors.length];

    const seriesData =
      seriesStyle || usePictorialLayout
        ? values.map((numericValue, pointIdx) => {
            const pointKey = String(pointIdx);
            const pointImage = seriesStyle?.pointImages?.[pointKey];
            return {
              value: numericValue,
              ...(usePictorialLayout
                ? { symbol: pointImage ? createStretchedPictureSymbol(pointImage) : 'rect' }
                : {}),
              itemStyle: {
                color: seriesStyle?.pointFills?.[pointKey] ?? seriesStyle?.fill ?? fallbackColor,
              },
            };
          })
        : values;

    const entry: BarSeriesOption | PictorialBarSeriesOption = {
      name: ctx.data.legends[seriesIdx],
      type: usePictorialLayout ? 'pictorialBar' : 'bar',
      data: seriesData,
      ...(usePictorialLayout
        ? {
            symbolSize: ['100%', '100%'],
            symbolRepeat: false,
            symbolClip: false,
            barGap: '20%',
            clip: true,
          }
        : {}),
      label: {
        show: seriesStyle?.showValue ?? true,
        ...ctx.rawLabelOption(seriesIdx),
      },
      itemStyle: {
        borderRadius: importedStyle ? 0 : defaultCornerRadius,
      },
    };

    if (importedStyle?.gapWidth !== undefined && (ctx.data.series.length === 1 || stack)) {
      const gap = Math.max(0, importedStyle.gapWidth);
      entry.barCategoryGap = `${(gap / (100 + gap)) * 100}%`;
    }
    if (stack) {
      entry.stack = 'A';
    }
    return entry;
  });

  return {
    color: ctx.themeColors,
    textStyle: ctx.textStyle,
    legend: ctx.cartesianLegend,
    grid: ctx.grid,
    xAxis:
      type === 'bar'
        ? categoryAxis
        : {
            ...valueAxis,
            axisLabel: { ...valueAxis.axisLabel, ...ctx.horizontalEndpointAlignment },
          },
    yAxis: type === 'bar' ? valueAxis : categoryAxis,
    series,
  };
}

function buildLineOption(
  ctx: ChartSharedContext,
  lineSmooth: boolean | undefined,
  stack: boolean | undefined,
): EChartOption {
  return {
    color: ctx.themeColors,
    textStyle: ctx.textStyle,
    legend: ctx.cartesianLegend,
    grid: ctx.grid,
    xAxis: {
      type: 'category',
      data: ctx.data.labels,
      axisLine: ctx.axisLine,
      axisLabel: ctx.categoryAxisLabel,
    },
    yAxis: {
      type: 'value',
      axisLine: ctx.axisLine,
      axisLabel: ctx.axisLabel,
      splitLine: ctx.splitLine,
    },
    series: ctx.plotSeries.map((values, seriesIdx) => {
      const item: LineSeriesOption = {
        name: ctx.data.legends[seriesIdx],
        type: 'line',
        data: values,
        smooth: lineSmooth,
        label: { show: true, ...ctx.rawLabelOption(seriesIdx) },
      };
      if (stack) item.stack = 'A';
      return item;
    }),
  };
}

function buildAreaOption(
  ctx: ChartSharedContext,
  stack: boolean | undefined,
  hasCustomPlotArea: boolean,
): EChartOption {
  return {
    color: ctx.themeColors,
    textStyle: ctx.textStyle,
    legend: ctx.cartesianLegend,
    grid: ctx.grid,
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: ctx.data.labels,
      axisLine: ctx.axisLine,
      axisLabel: { ...ctx.categoryAxisLabel, ...ctx.horizontalEndpointAlignment },
    },
    yAxis: {
      type: 'value',
      axisLine: ctx.axisLine,
      axisLabel: ctx.axisLabel,
      splitLine: ctx.splitLine,
    },
    series: ctx.plotSeries.map((values, seriesIdx) => {
      const seriesData = hasCustomPlotArea
        ? values
        : values.map((value, pointIdx) => ({
            value,
            label: {
              align:
                pointIdx === 0
                  ? ('left' as const)
                  : pointIdx === values.length - 1
                    ? ('right' as const)
                    : ('center' as const),
            },
          }));
      const item: LineSeriesOption = {
        name: ctx.data.legends[seriesIdx],
        type: 'line',
        data: seriesData,
        areaStyle: {},
        label: { show: true, ...ctx.rawLabelOption(seriesIdx) },
      };
      if (stack) item.stack = 'A';
      return item;
    }),
  };
}

function buildPieOrRingOption(type: 'pie' | 'ring', ctx: ChartSharedContext): EChartOption | null {
  const firstSeries = ctx.data.series[0];
  if (!Array.isArray(firstSeries)) return null;

  const pieData = firstSeries.map((value, idx) => ({
    value,
    name: ctx.data.labels[idx],
  }));
  const labelStyle = ctx.textColor ? { color: ctx.textColor } : {};

  const pieSeries: PieSeriesOption =
    type === 'pie'
      ? {
          type: 'pie',
          data: pieData,
          label: labelStyle,
          radius: '70%',
          emphasis: {
            itemStyle: {
              shadowBlur: 10,
              shadowOffsetX: 0,
              shadowColor: 'rgba(0, 0, 0, 0.5)',
            },
            label: { show: true, fontSize: 14, fontWeight: 'bold' },
          },
        }
      : {
          type: 'pie',
          data: pieData,
          label: labelStyle,
          radius: ['40%', '70%'],
          padAngle: 1,
          avoidLabelOverlap: false,
          itemStyle: { borderRadius: 4 },
          emphasis: {
            label: { show: true, fontSize: 14, fontWeight: 'bold' },
          },
        };

  return {
    color: ctx.themeColors,
    textStyle: ctx.textStyle,
    legend: { top: 'bottom', textStyle: ctx.textStyle },
    series: [pieSeries],
  };
}

function buildRadarOption(ctx: ChartSharedContext, lineColor: string | undefined): EChartOption {
  return {
    color: ctx.themeColors,
    textStyle: ctx.textStyle,
    legend: ctx.legend,
    radar: {
      indicator: ctx.data.labels.map((name) => ({ name })),
      splitLine: ctx.splitLine,
      axisLine: lineColor ? { lineStyle: { color: lineColor } } : undefined,
    },
    series: [
      {
        type: 'radar',
        data: ctx.data.series.map((values, idx) => ({
          value: values,
          name: ctx.data.legends[idx],
        })),
      },
    ],
  };
}

function buildScatterOption(ctx: ChartSharedContext): EChartOption | null {
  const xSeries = ctx.data.series[0];
  if (!Array.isArray(xSeries)) return null;

  const ySeries = ctx.data.series[1];
  const points = xSeries.map((x, idx) => [x, ySeries?.[idx] ?? x]);

  return {
    color: ctx.themeColors,
    textStyle: ctx.textStyle,
    grid: ctx.grid,
    xAxis: {
      axisLine: ctx.axisLine,
      axisLabel: { ...ctx.axisLabel, ...ctx.horizontalEndpointAlignment },
      splitLine: ctx.splitLine,
    },
    yAxis: {
      axisLine: ctx.axisLine,
      axisLabel: ctx.axisLabel,
      splitLine: ctx.splitLine,
    },
    series: [{ type: 'scatter', symbolSize: 12, data: points }],
  };
}

export function getChartOption(payload: ChartOptionPayload): EChartOption | null {
  const {
    type,
    data,
    themeColors,
    textColor,
    lineColor,
    lineSmooth,
    stack,
    percentStack,
    importedStyle,
  } = payload;

  if (!Array.isArray(data?.series) || data.series.length === 0 || !Array.isArray(data.labels)) {
    return null;
  }

  const normalize = Boolean(stack && percentStack && PERCENT_STACK_TYPES.has(type));
  const plotSeries = normalize ? computeNormalizedSeries(data.series) : data.series;
  const textStyle = textColor ? { color: textColor } : {};
  const axisLine = textColor ? { lineStyle: { color: textColor } } : undefined;
  const axisLabel = { show: true, color: textColor ?? DEFAULT_AXIS_COLOR };
  const categoryAxisLabel = {
    ...axisLabel,
    interval: data.labels.length <= 8 ? (0 as const) : ('auto' as const),
  };
  const horizontalEndpointAlignment = importedStyle?.plotArea
    ? {}
    : { alignMinLabel: 'left' as const, alignMaxLabel: 'right' as const };
  const splitLine = lineColor ? { lineStyle: { color: lineColor } } : {};
  const legend = data.series.length > 1 ? { top: 'bottom' as const, textStyle } : undefined;
  const cartesianLegend = legend
    ? { type: 'scroll' as const, bottom: 0, left: '4%', right: '4%', textStyle }
    : undefined;
  const grid = buildCartesianGrid(type, importedStyle, Boolean(cartesianLegend));

  const ctx: ChartSharedContext = {
    data,
    plotSeries,
    themeColors,
    textColor,
    textStyle,
    axisLine,
    axisLabel,
    categoryAxisLabel,
    horizontalEndpointAlignment,
    splitLine,
    legend,
    cartesianLegend,
    grid,
    normalize,
    rawLabelOption: (seriesIndex: number) =>
      normalize
        ? {
            formatter: ({ dataIndex }: { dataIndex: number }) =>
              String(data.series[seriesIndex][dataIndex]),
          }
        : {},
  };

  switch (type) {
    case 'bar':
    case 'column':
      return buildBarOrColumnOption(type, ctx, stack, importedStyle);
    case 'line':
      return buildLineOption(ctx, lineSmooth, stack);
    case 'area':
      return buildAreaOption(ctx, stack, Boolean(importedStyle?.plotArea));
    case 'pie':
    case 'ring':
      return buildPieOrRingOption(type, ctx);
    case 'radar':
      return buildRadarOption(ctx, lineColor);
    case 'scatter':
      return buildScatterOption(ctx);
    default:
      return null;
  }
}

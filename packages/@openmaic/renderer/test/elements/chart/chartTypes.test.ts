import { describe, expect, it } from 'vitest';
import { getChartOption } from '../../../src/elements/chart/chartOption';

describe('getChartOption across chart types', () => {
  const multiSeriesData = {
    labels: ['Q1', 'Q2', 'Q3'],
    legends: ['Revenue', 'Cost'],
    series: [
      [10, 20, 30],
      [5, 15, 25],
    ],
  };

  it('returns null when data is missing labels or series', () => {
    expect(
      getChartOption({
        type: 'bar',
        data: { labels: [], legends: [], series: [] },
        themeColors: ['#2563eb'],
      }),
    ).toBeNull();
    expect(
      getChartOption({
        type: 'pie',
        data: { labels: ['A'], legends: ['S'], series: [undefined as unknown as number[]] },
        themeColors: ['#2563eb'],
      }),
    ).toBeNull();
    expect(
      getChartOption({
        type: 'scatter',
        data: { labels: ['A'], legends: ['S'], series: [undefined as unknown as number[]] },
        themeColors: ['#2563eb'],
      }),
    ).toBeNull();
  });

  it('builds line chart options with smooth curves, stacking, and axis colors', () => {
    const option = getChartOption({
      type: 'line',
      data: multiSeriesData,
      themeColors: ['#1d4ed8', '#ea580c'],
      textColor: '#111827',
      lineColor: '#d1d5db',
      lineSmooth: true,
      stack: true,
    }) as Record<string, unknown>;

    expect(option.color).toEqual(['#1d4ed8', '#ea580c']);
    expect(option.textStyle).toEqual({ color: '#111827' });
    expect(option.legend).toMatchObject({ type: 'scroll', bottom: 0 });
    expect(option.yAxis).toMatchObject({
      type: 'value',
      axisLine: { lineStyle: { color: '#111827' } },
      splitLine: { lineStyle: { color: '#d1d5db' } },
    });
    expect(option.series).toEqual([
      expect.objectContaining({
        name: 'Revenue',
        type: 'line',
        smooth: true,
        stack: 'A',
        data: [10, 20, 30],
      }),
      expect.objectContaining({
        name: 'Cost',
        type: 'line',
        smooth: true,
        stack: 'A',
        data: [5, 15, 25],
      }),
    ]);
  });

  it('builds area chart options with inward endpoint labels when no plotArea is imported', () => {
    const option = getChartOption({
      type: 'area',
      data: multiSeriesData,
      themeColors: ['#2563eb', '#10b981'],
      stack: true,
    }) as {
      xAxis: { boundaryGap: boolean; axisLabel: Record<string, unknown> };
      series: Array<{
        areaStyle: Record<string, unknown>;
        data: Array<{ value: number; label: { align: string } }>;
      }>;
    };

    expect(option.xAxis.boundaryGap).toBe(false);
    expect(option.xAxis.axisLabel).toMatchObject({
      alignMinLabel: 'left',
      alignMaxLabel: 'right',
    });
    expect(option.series[0].areaStyle).toEqual({});
    expect(option.series[0].data.map((point) => point.label.align)).toEqual([
      'left',
      'center',
      'right',
    ]);
  });

  it('builds pie and ring chart options with distinct radii and legend placement', () => {
    const pie = getChartOption({
      type: 'pie',
      data: multiSeriesData,
      themeColors: ['#2563eb', '#f59e0b', '#10b981'],
      textColor: '#1f2937',
    }) as { legend: Record<string, unknown>; series: Array<Record<string, unknown>> };

    expect(pie.legend).toEqual({ top: 'bottom', textStyle: { color: '#1f2937' } });
    expect(pie.series[0]).toMatchObject({
      type: 'pie',
      radius: '70%',
      label: { color: '#1f2937' },
      data: [
        { value: 10, name: 'Q1' },
        { value: 20, name: 'Q2' },
        { value: 30, name: 'Q3' },
      ],
    });

    const ring = getChartOption({
      type: 'ring',
      data: multiSeriesData,
      themeColors: ['#2563eb', '#f59e0b', '#10b981'],
    }) as { series: Array<Record<string, unknown>> };

    expect(ring.series[0]).toMatchObject({
      type: 'pie',
      radius: ['40%', '70%'],
      padAngle: 1,
      avoidLabelOverlap: false,
      itemStyle: { borderRadius: 4 },
    });
  });

  it('builds radar chart options with indicators and optional axis line styling', () => {
    const option = getChartOption({
      type: 'radar',
      data: multiSeriesData,
      themeColors: ['#2563eb', '#ef4444'],
      lineColor: '#9ca3af',
    }) as {
      radar: { indicator: Array<{ name: string }>; axisLine: { lineStyle: { color: string } } };
      series: Array<{ type: string; data: Array<{ value: number[]; name: string }> }>;
    };

    expect(option.radar.indicator).toEqual([{ name: 'Q1' }, { name: 'Q2' }, { name: 'Q3' }]);
    expect(option.radar.axisLine).toEqual({ lineStyle: { color: '#9ca3af' } });
    expect(option.series[0]).toEqual({
      type: 'radar',
      data: [
        { value: [10, 20, 30], name: 'Revenue' },
        { value: [5, 15, 25], name: 'Cost' },
      ],
    });
  });

  it('builds scatter chart options pairing x/y series and falling back to x=y for a single series', () => {
    const paired = getChartOption({
      type: 'scatter',
      data: multiSeriesData,
      themeColors: ['#2563eb'],
    }) as { series: Array<{ type: string; symbolSize: number; data: number[][] }> };

    expect(paired.series[0]).toEqual({
      type: 'scatter',
      symbolSize: 12,
      data: [
        [10, 5],
        [20, 15],
        [30, 25],
      ],
    });

    const single = getChartOption({
      type: 'scatter',
      data: { labels: ['A', 'B'], legends: ['X'], series: [[2, 7]] },
      themeColors: ['#2563eb'],
    }) as { series: Array<{ data: number[][] }> };

    expect(single.series[0].data).toEqual([
      [2, 2],
      [7, 7],
    ]);
  });
});

// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PPTChartElement } from '@openmaic/dsl';
import { BaseChartElement } from '../../../src/elements/chart/BaseChartElement';

afterEach(cleanup);

const setOption = vi.fn();
const init = vi.fn(() => ({
  setOption,
  on: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
}));

const runtimeMock = vi.hoisted(() => ({
  shouldReject: false,
}));

vi.mock('../../../src/elements/chart/chartRuntime', () => ({
  loadChartRuntime: () =>
    runtimeMock.shouldReject
      ? Promise.reject(new Error('runtime unavailable'))
      : Promise.resolve({ init }),
}));

const chartElement: PPTChartElement = {
  id: 'chart-1',
  type: 'chart',
  left: 40,
  top: 60,
  width: 360,
  height: 220,
  rotate: 15,
  chartType: 'bar',
  fill: '#f8fafc',
  outline: { width: 2, color: '#334155', style: 'solid' },
  themeColors: ['#2563eb', '#f59e0b'],
  data: {
    labels: ['A', 'B'],
    legends: ['S1'],
    series: [[4, 8]],
  },
};

describe('BaseChartElement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runtimeMock.shouldReject = false;
  });

  it('renders positioned wrapper, rotation, fill, outline, and expands short theme palettes', async () => {
    const { container } = render(
      <BaseChartElement elementInfo={chartElement} target="thumbnail" />,
    );

    const root = container.querySelector('.base-element-chart') as HTMLElement;
    const rotated = container.querySelector('.rotate-wrapper') as HTMLElement;
    const content = container.querySelector('.element-content') as HTMLElement;

    expect(root.style.left).toBe('40px');
    expect(root.style.top).toBe('60px');
    expect(root.style.width).toBe('360px');
    expect(root.style.height).toBe('220px');
    expect(root.style.pointerEvents).toBe('none');
    expect(rotated.style.transform).toBe('rotate(15deg)');
    expect(content.style.backgroundColor).toBe('rgb(248, 250, 252)');
    expect(container.querySelector('.element-outline')).not.toBeNull();

    await waitFor(() => {
      expect(setOption).toHaveBeenCalledOnce();
    });
    const appliedOption = setOption.mock.calls[0][0] as { color: string[] };
    expect(appliedOption.color).toHaveLength(10);
    expect(appliedOption.color[0]).toBe('#2563eb');
  });

  it('transitions chart state to error when the runtime fails to load', async () => {
    runtimeMock.shouldReject = true;
    const { container } = render(<BaseChartElement elementInfo={chartElement} />);

    await waitFor(() => {
      expect(container.querySelector('.chart')?.getAttribute('data-chart-state')).toBe('error');
    });
    expect(container.querySelector('.chart')?.getAttribute('aria-busy')).toBe('false');
  });
});

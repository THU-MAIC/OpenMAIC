// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { PPTShapeElement } from '@openmaic/dsl';
import { useElementFill } from '../../../src/elements/shared/useElementFill';
import { PatternDefs } from '../../../src/elements/shape/PatternDefs';

afterEach(cleanup);

const baseShape: PPTShapeElement = {
  id: 'shape-7',
  type: 'shape',
  left: 0,
  top: 0,
  width: 100,
  height: 100,
  rotate: 0,
  viewBox: [100, 100],
  path: 'M 0 0 L 100 0 L 100 100 L 0 100 Z',
  fill: '#2563eb',
  fixedRatio: false,
};

function FillProbe({ element, source }: { element: PPTShapeElement; source: string }) {
  const { fill } = useElementFill(element, source);
  return <div data-testid="fill">{fill}</div>;
}

describe('useElementFill', () => {
  it('prioritizes pattern over gradient over solid fill and falls back to none', () => {
    const { getByTestId, rerender } = render(
      <FillProbe
        source="base"
        element={{
          ...baseShape,
          pattern: 'https://example.com/tex.png',
          gradient: {
            type: 'linear',
            rotate: 0,
            colors: [
              { pos: 0, color: '#fff' },
              { pos: 100, color: '#000' },
            ],
          },
        }}
      />,
    );
    expect(getByTestId('fill').textContent).toBe('url(#base-pattern-shape-7)');

    rerender(
      <FillProbe
        source="base"
        element={{
          ...baseShape,
          gradient: {
            type: 'radial',
            rotate: 0,
            colors: [
              { pos: 0, color: '#fff' },
              { pos: 100, color: '#000' },
            ],
          },
        }}
      />,
    );
    expect(getByTestId('fill').textContent).toBe('url(#base-gradient-shape-7)');

    rerender(<FillProbe source="base" element={baseShape} />);
    expect(getByTestId('fill').textContent).toBe('#2563eb');

    rerender(<FillProbe source="base" element={{ ...baseShape, fill: '' }} />);
    expect(getByTestId('fill').textContent).toBe('none');
  });
});

describe('PatternDefs', () => {
  it('renders an objectBoundingBox SVG pattern with sliced image fill', () => {
    const { container } = render(
      <svg>
        <defs>
          <PatternDefs id="base-pattern-shape-7" src="https://example.com/pattern.png" />
        </defs>
      </svg>,
    );
    const pattern = container.querySelector('pattern');
    const image = pattern?.querySelector('image');

    expect(pattern?.id).toBe('base-pattern-shape-7');
    expect(pattern?.getAttribute('patternUnits')).toBe('objectBoundingBox');
    expect(pattern?.getAttribute('patternContentUnits')).toBe('objectBoundingBox');
    expect(pattern?.getAttribute('width')).toBe('1');
    expect(pattern?.getAttribute('height')).toBe('1');
    expect(image?.getAttribute('href')).toBe('https://example.com/pattern.png');
    expect(image?.getAttribute('preserveAspectRatio')).toBe('xMidYMid slice');
  });
});

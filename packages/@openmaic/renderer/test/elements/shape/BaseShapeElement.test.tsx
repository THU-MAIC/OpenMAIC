// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { PPTShapeElement } from '@openmaic/dsl';
import { BaseShapeElement } from '../../../src/elements/shape/BaseShapeElement';

afterEach(cleanup);

const shapeElement: PPTShapeElement = {
  id: 'shape-1',
  type: 'shape',
  left: 20,
  top: 30,
  width: 200,
  height: 100,
  rotate: 10,
  viewBox: [200, 100],
  path: 'M 0 0 L 200 0 L 200 100 L 0 100 Z',
  fill: '#3b82f6',
  fixedRatio: false,
  text: {
    content: '<p>Shape label</p>',
    align: 'bottom',
    defaultFontName: 'Arial',
    defaultColor: '#ffffff',
    wordSpace: 2,
    lineHeight: 1.4,
  },
};

describe('BaseShapeElement', () => {
  it('renders pattern and gradient defs and counter-flips text when mirrored', () => {
    const { container } = render(
      <BaseShapeElement
        elementInfo={{
          ...shapeElement,
          flipH: true,
          opacity: 0.75,
          pattern: 'https://example.com/tex.png',
          gradient: {
            type: 'linear',
            rotate: 45,
            colors: [
              { pos: 0, color: '#000' },
              { pos: 100, color: '#fff' },
            ],
          },
        }}
      />,
    );

    const content = container.querySelector('.element-content') as HTMLElement;
    const label = container.querySelector('.shape-text') as HTMLElement;
    const path = container.querySelector('svg path') as SVGPathElement;

    expect(content.style.transform).toBe('rotateY(180deg)');
    expect(label.style.transform).toBe('rotateY(180deg)');
    expect(label.style.justifyContent).toBe('flex-end');
    expect(content.style.opacity).toBe('0.75');
    expect(container.querySelector('#base-pattern-shape-1')).not.toBeNull();
    expect(container.querySelector('#base-gradient-shape-1')).not.toBeNull();
    expect(path.getAttribute('fill')).toBe('url(#base-pattern-shape-1)');
  });

  it('expands the SVG viewport when the path extends beyond its viewBox', () => {
    const { container } = render(
      <BaseShapeElement
        elementInfo={{
          ...shapeElement,
          path: 'M -50 -20 L 250 130',
        }}
      />,
    );

    const svg = container.querySelector('svg') as SVGSVGElement;
    expect(Number(svg.getAttribute('width'))).toBeGreaterThan(200);
    expect(Number(svg.getAttribute('height'))).toBeGreaterThan(100);
    expect(svg.style.left).toBe('-50px');
    expect(svg.style.top).toBe('-20px');
  });

  it('passes default label content to renderLabel', () => {
    const { container } = render(
      <BaseShapeElement
        elementInfo={shapeElement}
        renderLabel={(element, defaultContent) => (
          <div data-custom-label={element.id}>{defaultContent}</div>
        )}
      />,
    );

    const wrapper = container.querySelector('[data-custom-label="shape-1"]');
    expect(wrapper).not.toBeNull();
    expect(wrapper?.textContent).toContain('Shape label');
  });
});

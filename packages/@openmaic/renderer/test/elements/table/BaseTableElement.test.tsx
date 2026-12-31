// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { PPTTableElement } from '@openmaic/dsl';
import { BaseTableElement } from '../../../src/elements/table/BaseTableElement';

afterEach(cleanup);

const tableElement: PPTTableElement = {
  id: 'table-1',
  type: 'table',
  left: 16,
  top: 24,
  width: 300,
  height: 120,
  rotate: 5,
  colWidths: [0.5, 0.5],
  cellMinHeight: 36,
  outline: { width: 1, color: '#cbd5e1', style: 'solid' },
  data: [
    [
      { id: 'c1', text: 'Header 1', colspan: 1, rowspan: 1 },
      { id: 'c2', text: 'Header 2', colspan: 1, rowspan: 1 },
    ],
  ],
};

describe('BaseTableElement', () => {
  it('renders table geometry, rotation, thumbnail pointer-events, and StaticTable', () => {
    const { container } = render(
      <BaseTableElement elementInfo={tableElement} target="thumbnail" />,
    );

    const root = container.querySelector('.base-element-table') as HTMLElement;
    const rotated = container.querySelector('.rotate-wrapper') as HTMLElement;

    expect(root.style.left).toBe('16px');
    expect(root.style.top).toBe('24px');
    expect(root.style.width).toBe('300px');
    expect(root.style.height).toBe('120px');
    expect(root.style.pointerEvents).toBe('none');
    expect(rotated.style.transform).toBe('rotate(5deg)');
    expect(container.querySelector('table')).not.toBeNull();
    expect(container.textContent).toContain('Header 1');
  });

  it('delegates content rendering to renderContent when provided', () => {
    const { container } = render(
      <BaseTableElement
        elementInfo={tableElement}
        renderContent={(element) => <div data-editor-table={element.id} />}
      />,
    );

    expect(container.querySelector('[data-editor-table="table-1"]')).not.toBeNull();
    expect(container.querySelector('table')).toBeNull();
  });
});

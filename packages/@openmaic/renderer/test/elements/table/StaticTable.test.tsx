// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { PPTTableElement } from '@openmaic/dsl';
import { StaticTable } from '../../../src/elements/table/StaticTable';

const table: PPTTableElement = {
  id: 'table-1',
  type: 'table',
  left: 0,
  top: 0,
  width: 240,
  height: 80,
  rotate: 0,
  colWidths: [1],
  cellMinHeight: 80,
  outline: { width: 1, color: '#333333', style: 'solid' },
  data: [[{ id: 'cell-1', colspan: 1, rowspan: 1, text: 'Centered by default' }]],
};

afterEach(cleanup);

describe('StaticTable', () => {
  it('vertically centers a cell when no explicit vertical alignment is stored', () => {
    const { container } = render(<StaticTable elementInfo={table} />);

    expect(
      (container.querySelector('.slide-renderer-cell-text') as HTMLElement).style.justifyContent,
    ).toBe('center');
  });
});

describe('StaticTable malformed persisted data', () => {
  it.each([
    {
      data: [
        table.data[0],
        'not a row',
        'another invalid row',
        { color: '#333', style: 'solid', width: 1 },
      ],
    },
    { data: null },
    { data: [[null]] },
    { data: [['not a cell']] },
    { data: [[{ text: { unexpected: true } }]] },
    { colWidths: null },
  ])('omits an unrenderable table without crashing its siblings: %j', (patch) => {
    const malformed = { ...table, ...patch } as unknown as PPTTableElement;
    const { container } = render(
      <>
        <p>Other slide content</p>
        <StaticTable elementInfo={malformed} />
      </>,
    );
    expect(container.textContent).toBe('Other slide content');
    expect(container.querySelector('table')).toBeNull();
  });

  it('can switch between valid and invalid persisted tables without changing hook order', () => {
    const { container, rerender } = render(<StaticTable elementInfo={table} />);
    expect(container.querySelector('td')?.textContent).toBe('Centered by default');
    rerender(
      <StaticTable elementInfo={{ ...table, data: [null] } as unknown as PPTTableElement} />,
    );
    expect(container.querySelector('table')).toBeNull();
    rerender(<StaticTable elementInfo={table} />);
    expect(container.querySelector('td')?.textContent).toBe('Centered by default');
  });
});

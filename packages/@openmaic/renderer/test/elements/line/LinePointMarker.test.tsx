// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { LinePointMarker } from '../../../src/elements/line/LinePointMarker';

afterEach(cleanup);

describe('LinePointMarker', () => {
  it('rotates start arrows by 180 degrees and keeps end arrows at 0 degrees', () => {
    const { container } = render(
      <svg>
        <defs>
          <LinePointMarker id="line-1" position="start" type="arrow" baseSize={4} color="#111111" />
          <LinePointMarker id="line-1" position="end" type="arrow" baseSize={4} color="#222222" />
        </defs>
      </svg>,
    );

    const startMarker = container.querySelector('#line-1-arrow-start');
    const endMarker = container.querySelector('#line-1-arrow-end');

    expect(startMarker?.getAttribute('markerWidth')).toBe('12');
    expect(startMarker?.getAttribute('refX')).toBe('6');
    expect(startMarker?.querySelector('path')?.getAttribute('transform')).toContain(
      'rotate(180, 5, 5)',
    );
    expect(endMarker?.querySelector('path')?.getAttribute('transform')).toContain(
      'rotate(0, 5, 5)',
    );
  });

  it('clamps marker base size to at least 2 and renders circular dot paths', () => {
    const { container } = render(
      <svg>
        <defs>
          <LinePointMarker id="line-2" position="start" type="dot" baseSize={0.5} color="#dc2626" />
        </defs>
      </svg>,
    );

    const marker = container.querySelector('#line-2-dot-start');
    const path = marker?.querySelector('path');

    expect(marker?.getAttribute('markerWidth')).toBe('6');
    expect(marker?.getAttribute('markerHeight')).toBe('6');
    expect(path?.getAttribute('fill')).toBe('#dc2626');
    expect(path?.getAttribute('d')).toContain('a5 5');
  });
});

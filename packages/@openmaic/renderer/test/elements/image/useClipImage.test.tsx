// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { PPTImageElement } from '@openmaic/dsl';
import { useClipImage } from '../../../src/elements/image/useClipImage';

afterEach(cleanup);

const baseImage: PPTImageElement = {
  id: 'img-1',
  type: 'image',
  left: 0,
  top: 0,
  width: 200,
  height: 100,
  rotate: 0,
  src: 'https://example.com/a.png',
  fixedRatio: true,
};

function ClipProbe({ element }: { element: PPTImageElement }) {
  const result = useClipImage(element);
  return <pre data-testid="result">{JSON.stringify(result)}</pre>;
}

describe('useClipImage', () => {
  it('returns default rect clip and full-frame image position when unclipped', () => {
    const { getByTestId } = render(<ClipProbe element={baseImage} />);
    const parsed = JSON.parse(getByTestId('result').textContent!);

    expect(parsed.clipShape.type).toBe('rect');
    expect(parsed.clipShape.style).toBe('');
    expect(parsed.imgPosition).toEqual({
      top: '0',
      left: '0',
      width: '100%',
      height: '100%',
    });
  });

  it('computes crop offset and scale percentages from clip range', () => {
    const { getByTestId } = render(
      <ClipProbe
        element={{
          ...baseImage,
          clip: {
            shape: 'ellipse',
            range: [
              [25, 10],
              [75, 60],
            ],
          },
        }}
      />,
    );
    const parsed = JSON.parse(getByTestId('result').textContent!);

    expect(parsed.clipShape.type).toBe('ellipse');
    expect(parsed.clipShape.style).toBe('ellipse(50% 50% at 50% 50%)');
    expect(parsed.imgPosition).toEqual({
      left: '-50%',
      top: '-20%',
      width: '200%',
      height: '200%',
    });
  });

  it('applies explicit border radius (including 0) on rounded-rect and rect clips', () => {
    const { getByTestId, rerender } = render(
      <ClipProbe
        element={{
          ...baseImage,
          radius: 16,
          clip: {
            shape: 'roundRect',
            range: [
              [0, 0],
              [100, 100],
            ],
          },
        }}
      />,
    );
    expect(JSON.parse(getByTestId('result').textContent!).clipShape).toMatchObject({
      radius: '16px',
      style: 'inset(0 round 16px)',
    });

    rerender(<ClipProbe element={{ ...baseImage, radius: 0 }} />);
    expect(JSON.parse(getByTestId('result').textContent!).clipShape).toMatchObject({
      radius: '0px',
      style: 'inset(0 round 0px)',
    });
  });

  it('falls back to rect when an unknown clip shape key is supplied', () => {
    const { getByTestId } = render(
      <ClipProbe
        element={{
          ...baseImage,
          clip: {
            shape: 'nonexistent-shape',
            range: [
              [0, 0],
              [100, 100],
            ],
          },
        }}
      />,
    );
    expect(JSON.parse(getByTestId('result').textContent!).clipShape.type).toBe('rect');
  });
});

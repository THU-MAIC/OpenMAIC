// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { SlideBackground } from '@openmaic/dsl';
import { useSlideBackgroundStyle } from '../../src/hooks/useSlideBackgroundStyle';

afterEach(cleanup);

function BackgroundProbe({ background }: { background?: SlideBackground }) {
  const { backgroundStyle } = useSlideBackgroundStyle(background);
  return <pre data-testid="bg">{JSON.stringify(backgroundStyle)}</pre>;
}

function readStyle(node: HTMLElement): Record<string, string> {
  return JSON.parse(node.textContent ?? '{}');
}

describe('useSlideBackgroundStyle', () => {
  it('defaults to white when background is omitted', () => {
    const { getByTestId } = render(<BackgroundProbe />);
    expect(readStyle(getByTestId('bg'))).toEqual({ backgroundColor: '#fff' });
  });

  it('resolves solid color backgrounds', () => {
    const { getByTestId } = render(
      <BackgroundProbe background={{ type: 'solid', color: '#1e293b' }} />,
    );
    expect(readStyle(getByTestId('bg'))).toEqual({ backgroundColor: '#1e293b' });
  });

  it('resolves cover, repeat, and missing-source image backgrounds', () => {
    const { getByTestId, rerender } = render(
      <BackgroundProbe
        background={{
          type: 'image',
          image: { src: 'https://example.com/bg.png', size: 'cover' },
        }}
      />,
    );
    expect(readStyle(getByTestId('bg'))).toEqual({
      backgroundImage: 'url(https://example.com/bg.png)',
      backgroundRepeat: 'no-repeat',
      backgroundSize: 'cover',
    });

    rerender(
      <BackgroundProbe
        background={{
          type: 'image',
          image: { src: 'https://example.com/tile.png', size: 'repeat' },
        }}
      />,
    );
    expect(readStyle(getByTestId('bg'))).toEqual({
      backgroundImage: 'url(https://example.com/tile.png)',
      backgroundRepeat: 'repeat',
      backgroundSize: 'contain',
    });

    rerender(
      <BackgroundProbe
        background={{
          type: 'image',
          image: { src: '', size: 'cover' },
        }}
      />,
    );
    expect(readStyle(getByTestId('bg'))).toEqual({ backgroundColor: '#fff' });
  });

  it('resolves linear and radial gradient backgrounds', () => {
    const { getByTestId, rerender } = render(
      <BackgroundProbe
        background={{
          type: 'gradient',
          gradient: {
            type: 'linear',
            rotate: 90,
            colors: [
              { pos: 0, color: '#ffffff' },
              { pos: 100, color: '#000000' },
            ],
          },
        }}
      />,
    );
    expect(readStyle(getByTestId('bg'))).toEqual({
      backgroundImage: 'linear-gradient(90deg, #ffffff 0%,#000000 100%)',
    });

    rerender(
      <BackgroundProbe
        background={{
          type: 'gradient',
          gradient: {
            type: 'radial',
            rotate: 0,
            colors: [
              { pos: 0, color: '#ff0000' },
              { pos: 100, color: '#0000ff' },
            ],
          },
        }}
      />,
    );
    expect(readStyle(getByTestId('bg'))).toEqual({
      backgroundImage: 'radial-gradient(#ff0000 0%,#0000ff 100%)',
    });
  });
});

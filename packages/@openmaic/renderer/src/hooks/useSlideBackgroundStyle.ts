import { useMemo, type CSSProperties } from 'react';
import type { SlideBackground } from '@openmaic/dsl';

const DEFAULT_BACKGROUND_STYLE: CSSProperties = { backgroundColor: '#fff' };

function resolveBackgroundStyle(background: SlideBackground | undefined): CSSProperties {
  if (!background) {
    return DEFAULT_BACKGROUND_STYLE;
  }

  switch (background.type) {
    case 'solid':
      return { backgroundColor: background.color };

    case 'image': {
      const image = background.image;
      if (!image?.src) {
        return DEFAULT_BACKGROUND_STYLE;
      }
      if (image.size === 'repeat') {
        return {
          backgroundImage: `url(${image.src})`,
          backgroundRepeat: 'repeat',
          backgroundSize: 'contain',
        };
      }
      return {
        backgroundImage: `url(${image.src})`,
        backgroundRepeat: 'no-repeat',
        backgroundSize: image.size || 'cover',
      };
    }

    case 'gradient': {
      const gradient = background.gradient;
      if (!gradient) {
        return DEFAULT_BACKGROUND_STYLE;
      }
      const stops = gradient.colors.map((stop) => `${stop.color} ${stop.pos}%`).join(',');
      if (gradient.type === 'radial') {
        return { backgroundImage: `radial-gradient(${stops})` };
      }
      return { backgroundImage: `linear-gradient(${gradient.rotate}deg, ${stops})` };
    }

    default:
      return DEFAULT_BACKGROUND_STYLE;
  }
}

export function useSlideBackgroundStyle(background: SlideBackground | undefined) {
  const backgroundStyle = useMemo<CSSProperties>(
    () => resolveBackgroundStyle(background),
    [background],
  );

  return { backgroundStyle };
}

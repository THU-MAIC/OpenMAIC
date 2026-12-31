import { useMemo } from 'react';
import type { PPTShapeElement } from '@openmaic/dsl';

export function useElementFill(element: PPTShapeElement, source: string) {
  const { id, pattern, gradient, fill: solidFill } = element;

  const fill = useMemo(() => {
    if (pattern) {
      return `url(#${source}-pattern-${id})`;
    }
    if (gradient) {
      return `url(#${source}-gradient-${id})`;
    }
    return solidFill || 'none';
  }, [pattern, gradient, solidFill, id, source]);

  return { fill };
}

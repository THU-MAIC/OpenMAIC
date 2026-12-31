import { useMemo } from 'react';
import type { PPTImageElement } from '@openmaic/dsl';
import { CLIPPATHS, ClipPathTypes, type ClipPathDef } from './clipPaths';

interface ImageCropPosition {
  top: string;
  left: string;
  width: string;
  height: string;
}

const FULL_FRAME_POSITION: ImageCropPosition = {
  top: '0',
  left: '0',
  width: '100%',
  height: '100%',
};

function resolveClipShape(
  clip: PPTImageElement['clip'],
  radius: PPTImageElement['radius'],
): ClipPathDef {
  const shapeKey = clip?.shape || ClipPathTypes.RECT;
  const baseShape = clip ? (CLIPPATHS[shapeKey] ?? CLIPPATHS.rect) : CLIPPATHS.rect;

  if (baseShape.radius !== undefined && radius !== undefined) {
    return {
      ...baseShape,
      radius: `${radius}px`,
      style: `inset(0 round ${radius}px)`,
    };
  }
  return baseShape;
}

function resolveCropPosition(clip: PPTImageElement['clip']): ImageCropPosition {
  if (!clip?.range) {
    return FULL_FRAME_POSITION;
  }

  const [[startX, startY], [endX, endY]] = clip.range;
  const widthRatio = (endX - startX) / 100;
  const heightRatio = (endY - startY) / 100;

  return {
    left: `${-(startX / widthRatio)}%`,
    top: `${-(startY / heightRatio)}%`,
    width: `${100 / widthRatio}%`,
    height: `${100 / heightRatio}%`,
  };
}

export function useClipImage(element: PPTImageElement) {
  const clipShape = useMemo(
    () => resolveClipShape(element.clip, element.radius),
    [element.clip, element.radius],
  );

  const imgPosition = useMemo(() => resolveCropPosition(element.clip), [element.clip]);

  return { clipShape, imgPosition };
}

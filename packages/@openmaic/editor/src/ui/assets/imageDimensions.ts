export interface NaturalImageDimensions {
  readonly width: number;
  readonly height: number;
}

export function readImageDimensions(src: string): Promise<NaturalImageDimensions | undefined> {
  if (typeof Image === 'undefined') return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const image = new Image();
    // A loaded SVG may lack intrinsic dimensions. Only a load error means it is unusable.
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => resolve(undefined);
    image.src = src;
  });
}

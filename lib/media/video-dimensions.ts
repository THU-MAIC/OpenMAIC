/**
 * Estimated pixel size of a generated video, for providers whose task result
 * names no width or height. The resolution tier is taken as the short side
 * (720p is 1280×720 landscape, 720×1280 portrait) and the long side follows
 * the aspect ratio, rounded to an even number of pixels. This is an estimate:
 * the providers do not document their output sizes.
 */
export function estimateVideoDimensions(
  shortSide: number,
  aspectRatio?: string,
): { width: number; height: number } {
  const [w, h] = (aspectRatio ?? '').split(':').map(Number);
  // `adaptive`, a missing ratio, or any other stored string: assume 16:9.
  const [a, b] = w > 0 && h > 0 ? [w, h] : [16, 9];
  const long = Math.round((shortSide * Math.max(a, b)) / Math.min(a, b) / 2) * 2;
  return a >= b ? { width: long, height: shortSide } : { width: shortSide, height: long };
}

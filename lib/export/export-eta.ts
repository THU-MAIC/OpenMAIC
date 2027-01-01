/** Below this percent the estimate is too noisy to show. */
const MIN_PERCENT = 3;
/**
 * Weight of the newest speed sample. Lower is smoother and slower to react. The
 * recent speed is smoothed rather than the average of the whole run, because a
 * video is not made at an even pace.
 */
const SMOOTHING = 0.3;

/**
 * Projects the time left from the recent speed. Only forward progress updates
 * it, so a stage that stands still does not make the estimate grow.
 */
export function createEta(): (progress: number) => number | null {
  let last: { percent: number; at: number } | null = null;
  let speed: number | null = null;
  let etaMs: number | null = null;
  return (progress) => {
    const percent = progress * 100;
    const at = Date.now();
    if (last && percent > last.percent && at > last.at) {
      const sample = (percent - last.percent) / (at - last.at);
      speed = speed == null ? sample : SMOOTHING * sample + (1 - SMOOTHING) * speed;
    }
    if (percent >= MIN_PERCENT && percent < 100 && speed) etaMs = (100 - percent) / speed;
    if (!last || percent > last.percent) last = { percent, at };
    return etaMs;
  };
}

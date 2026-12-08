/** Can the learner see this line if the explanation board moves aside?
 * The editor owns its line positions. The outer scroll area can clip the line
 * and a floating conversation can cover it without scrolling Monaco at all. */
export function observeCodeLine(
  anchor: HTMLElement,
  editor: HTMLElement,
  report: (visible: boolean) => void,
) {
  const layers = anchor.closest('[data-pbl-focus-owner]')?.querySelector('[data-companion-area]');
  let active = true;
  let inViewport = false;
  let frame = 0;
  const check = () => {
    frame = 0;
    if (!active || !inViewport) return;
    const rect = anchor.getBoundingClientRect();
    const surface = document
      .elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      .find((element) => !element.closest('.pbl-explain-board'));
    report(!!surface && editor.contains(surface));
  };
  const schedule = () => {
    if (active && inViewport && !frame) frame = requestAnimationFrame(check);
  };
  const intersection = new IntersectionObserver(
    (entries) => {
      if (!active) return;
      const entry = entries.at(-1);
      inViewport = !!entry?.isIntersecting && entry.intersectionRatio === 1;
      if (inViewport) schedule();
      else report(false);
    },
    { threshold: 1 },
  );
  intersection.observe(anchor);
  // Window drags, resizing and layout switches update the overlay DOM. Coalesce
  // changes within a frame and stop watching when this pointer leaves the editor.
  const overlay = new MutationObserver(schedule);
  if (layers) {
    overlay.observe(layers, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class'],
    });
    layers.addEventListener('transitionend', schedule);
  }
  return () => {
    active = false;
    intersection.disconnect();
    overlay.disconnect();
    layers?.removeEventListener('transitionend', schedule);
    cancelAnimationFrame(frame);
    report(false);
  };
}

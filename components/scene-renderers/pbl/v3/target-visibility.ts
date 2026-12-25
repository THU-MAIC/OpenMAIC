/** The board itself will move aside. Other workbench windows will stay in place. */
export function visibleAfterBoardYields(surface: HTMLElement, x: number, y: number) {
  const hit = surface.ownerDocument
    .elementsFromPoint(x, y)
    .find((element) => !element.closest('.pbl-explain-board'));
  return !!hit && surface.contains(hit);
}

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
    report(visibleAfterBoardYields(editor, rect.left + rect.width / 2, rect.top + rect.height / 2));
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
  // Monaco moves the anchor on scroll and layout. It can move out from under
  // the floating conversation without changing its viewport intersection.
  const geometry = new MutationObserver((changes) => {
    if (changes.some((change) => change.target === anchor)) {
      // A scroll can also leave only half a line visible. Wait for the new
      // intersection before hit-testing instead of trusting the previous ratio.
      inViewport = false;
      intersection.takeRecords();
      intersection.unobserve(anchor);
      intersection.observe(anchor);
    } else schedule();
  });
  geometry.observe(anchor, { attributes: true, attributeFilter: ['style'] });
  if (layers) {
    geometry.observe(layers, {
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
    geometry.disconnect();
    layers?.removeEventListener('transitionend', schedule);
    cancelAnimationFrame(frame);
    report(false);
  };
}

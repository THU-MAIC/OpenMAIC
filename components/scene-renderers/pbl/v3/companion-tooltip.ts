/** The companion overlay clips at the work area, which can start well below the viewport. */
export function placeCompanionTooltip(face: HTMLElement, tooltip: HTMLElement, viewportInset = 6) {
  const faceRect = face.getBoundingClientRect();
  const sx = face.offsetWidth ? faceRect.width / face.offsetWidth || 1 : 1;
  const sy = face.offsetHeight ? faceRect.height / face.offsetHeight || 1 : 1;
  const local = (box: DOMRect) => ({
    left: box.left / sx,
    top: box.top / sy,
    right: box.right / sx,
    bottom: box.bottom / sy,
    width: box.width / sx,
    height: box.height / sy,
  });
  const host = face.closest('[data-companion-content], [data-companion-area]');
  const area = host && local(host.getBoundingClientRect());
  // The full-width workbench can extend into the root scrollbar gutter. Keep the
  // label and its tour outline within the part of the page that is painted.
  const page = document.documentElement.getBoundingClientRect();
  const visibleRight = Math.min(window.innerWidth, page.width ? page.right : Infinity);
  const left = Math.max((Math.max(0, page.left) + viewportInset) / sx, (area?.left ?? 0) + 6);
  const top = Math.max(0, area?.top ?? 0) + 6;
  const right = Math.min((visibleRight - viewportInset) / sx, (area?.right ?? Infinity) - 6);
  const bottom = Math.min(window.innerHeight / sy, area?.bottom ?? Infinity) - 6;
  const rect = local(faceRect);
  const gap = 6;
  const setRoom = (width: number) =>
    tooltip.style.setProperty('--pbl-tip-room', `${Math.max(0, width)}px`);
  setRoom(right - left);
  const compact = face.closest<HTMLElement>('.pbl-compact-companion');
  const tools = Array.from(
    compact?.querySelectorAll(
      '.pbl-audio-orbit button, .pbl-compact-ribbon, .pbl-stage-shortcut, [data-compact-volume]:not([inert])',
    ) ?? [],
    (item) => local(item.getBoundingClientRect()),
  ).filter((tool) => tool.width > 0 && tool.height > 0);
  const centered = rect.left + (rect.width - tooltip.offsetWidth) / 2;
  let x = Math.max(left, Math.min(centered, right - tooltip.offsetWidth));
  // At an edge a centered tip extends inward over the action menu. Clear its
  // upper edge as well as the face before considering the space below.
  const above = tools.filter((tool) => tool.left < x + tooltip.offsetWidth && tool.right > x);
  let y = Math.min(rect.top, ...above.map((tool) => tool.top)) - gap - tooltip.offsetHeight;
  if (y < top) {
    const composer = compact?.querySelector<HTMLElement>('.pbl-avatar-composer');
    const input = composer && local(composer.getBoundingClientRect());
    const opensRight = compact
      ? compact.dataset.facing === 'right'
      : right - rect.right >= rect.left - left;
    const row = input ?? rect;
    x = opensRight ? row.left : row.right - tooltip.offsetWidth;
    y = row.bottom + gap;
    const sideGap = 8;
    const sideRoom = opensRight ? right - row.right - sideGap : row.left - sideGap - left;
    if (
      input &&
      composer?.dataset.expanded === 'false' &&
      sideRoom >= Math.min(88, tooltip.offsetWidth)
    ) {
      setRoom(sideRoom);
      const sideX = opensRight ? input.right + sideGap : input.left - sideGap - tooltip.offsetWidth;
      const overlapsTool = tools.some(
        (tool) =>
          tool.left < sideX + tooltip.offsetWidth &&
          tool.right > sideX &&
          tool.top < input.top + tooltip.offsetHeight &&
          tool.bottom > input.top,
      );
      if (!overlapsTool && input.top + tooltip.offsetHeight <= bottom) {
        x = sideX;
        y = input.top;
      } else setRoom(right - left);
    }
    if (!compact || y + tooltip.offsetHeight > bottom) {
      // A floating face has no input or orbit. In a short compact area use the room
      // beyond all the controls, so clamping the tooltip never drags it over the input.
      const farLeft = Math.min(rect.left, row.left, ...tools.map((tool) => tool.left));
      const farRight = Math.max(rect.right, row.right, ...tools.map((tool) => tool.right));
      const before = farLeft - gap - left;
      const after = right - farRight - gap;
      setRoom(Math.max(before, after));
      x = after >= before ? farRight + gap : farLeft - gap - tooltip.offsetWidth;
      y = rect.top + (rect.height - tooltip.offsetHeight) / 2;
    }
  }
  tooltip.style.left = `${Math.max(left, Math.min(x, right - tooltip.offsetWidth)) - rect.left}px`;
  tooltip.style.top = `${Math.max(top, Math.min(y, bottom - tooltip.offsetHeight)) - rect.top}px`;
}

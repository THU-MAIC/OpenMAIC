const GAP = 5;
const MARGIN = 5;

/** Centre the vertical level above the speaker; at the top edge it opens towards the work area. */
export function placeCompanionVolume(
  control: HTMLElement,
  popup: HTMLElement,
  onCrossing: (inside: boolean) => void,
) {
  const companion = control.closest<HTMLElement>('.pbl-compact-companion');
  const area = control.closest<HTMLElement>('[data-companion-content]');
  const panel = popup.firstElementChild as HTMLElement | null;
  if (!area || !companion || !panel) return;
  const ribbon = control.closest<HTMLElement>('.pbl-compact-ribbon');
  const composer = companion.querySelector<HTMLElement>('.pbl-avatar-composer');
  const advance = companion.querySelector<HTMLElement>('.pbl-stage-shortcut');
  const obstacles = [ribbon, composer, advance].filter((node): node is HTMLElement => !!node);
  let bridge: DOMRect | undefined;
  const place = () => {
    const rect = control.getBoundingClientRect();
    const bounds = area.getBoundingClientRect();
    const width = panel.offsetWidth,
      height = panel.offsetHeight;
    if (!rect.width || !rect.height || !width || !height) return;
    const sx = rect.width / control.offsetWidth,
      sy = rect.height / control.offsetHeight;
    const left = Math.max(
      bounds.left + MARGIN * sx,
      Math.min(rect.left + (rect.width - width * sx) / 2, bounds.right - (MARGIN + width) * sx),
    );
    const right = left + width * sx;
    const occupied = obstacles
      .map((node) => node.getBoundingClientRect())
      .filter((box) => box.width > 0 && box.height > 0 && box.left < right && box.right > left);
    const above = Math.min(rect.top, ...occupied.map((box) => box.top)) - (height + GAP) * sy;
    const below = Math.max(rect.bottom, ...occupied.map((box) => box.bottom)) + GAP * sy;
    const top =
      above >= bounds.top + MARGIN * sy
        ? above
        : Math.min(below, bounds.bottom - (height + MARGIN) * sy);
    popup.dataset.compactVolume = '';
    popup.style.left = `${(left - rect.left) / sx}px`;
    popup.style.top = `${(top - rect.top) / sy}px`;
    const from = top <= rect.top ? top + height * sy : rect.bottom;
    const to = top <= rect.top ? rect.top : top;
    bridge = new DOMRect(
      Math.min(left, rect.left),
      from,
      Math.max(right, rect.right) - Math.min(left, rect.left),
      Math.max(0, to - from),
    );
  };
  let crossing = false;
  const onMove = (event: PointerEvent) => {
    const inside =
      !!bridge &&
      event.clientX >= bridge.left &&
      event.clientX <= bridge.right &&
      event.clientY >= bridge.top &&
      event.clientY <= bridge.bottom;
    if (inside || crossing) onCrossing(inside || control.contains(event.target as Node));
    crossing = inside;
  };
  place();
  window.addEventListener('pointermove', onMove);
  const observer = new ResizeObserver(place);
  for (const node of [area, panel, ...obstacles]) observer.observe(node);
  return () => {
    observer.disconnect();
    window.removeEventListener('pointermove', onMove);
    delete popup.dataset.compactVolume;
    popup.style.removeProperty('left');
    popup.style.removeProperty('top');
  };
}

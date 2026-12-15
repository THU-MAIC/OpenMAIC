import type { WindowRect } from '@/components/ui/floating-window';

export const COMPANION_SIZE = 76;
export const COMPANION_RIGHT = 40;
export const CONVERSATION_MIN_HEIGHT = 360;

// Leave the application's bottom controls exposed, but keep room above for the role's cards.
export function companionHomeBottom(height: number) {
  return Math.min(160, Math.round(height / 3));
}

export function initialConversationWindow({ width, height }: { width: number; height: number }) {
  const inset = 16;
  const bottom = companionHomeBottom(height);
  const w = Math.min(440, width - 2 * inset);
  const avatarSpace = COMPANION_RIGHT + COMPANION_SIZE + inset;
  const aboveAvatar = bottom + COMPANION_SIZE + 12;
  // A short workbench can fit a full conversation beside the avatar instead of over it.
  const beside =
    height - aboveAvatar - inset < CONVERSATION_MIN_HEIGHT && width >= w + avatarSpace + inset;
  const clearance = beside ? bottom : aboveAvatar;
  const h = Math.min(620, Math.max(CONVERSATION_MIN_HEIGHT, height - clearance - inset));
  return {
    x: width - w - (beside ? avatarSpace : inset),
    y: Math.max(0, height - clearance - h),
    width: w,
    height: h,
  };
}

export type CompanionAnchor = { right: number; bottom: number };

export function readCompanionAnchor(area: HTMLElement | null | undefined): CompanionAnchor | null {
  const face = area?.querySelector<HTMLElement>('[data-testid="pbl-companion-avatar"]');
  // Switching between compact and floating must not turn the responsive home into a saved drag.
  if (!area || !face || face.closest('[data-companion-home]')) return null;
  const frame = area.getBoundingClientRect();
  const avatar = face.getBoundingClientRect();
  if (!frame.width || !frame.height || !avatar.width || !area.clientWidth || !area.clientHeight)
    return null;
  return {
    right: ((frame.right - avatar.right) * area.clientWidth) / frame.width,
    bottom: ((frame.bottom - avatar.bottom) * area.clientHeight) / frame.height,
  };
}

type Size = Pick<WindowRect, 'width' | 'height'>;
type Corner = { horizontal: 'left' | 'right'; vertical: 'top' | 'bottom' };
type Point = { x: number; y: number };
const GAP = 8;
const INSET = 6;
// One toolbar row shorter than the previous 736px pane, before fitting above or below the face.
const DEFAULT_PANE = { width: 492, height: 704 };

export function companionRestAnchor(width: number, hasComposer = true): CompanionAnchor {
  return { right: width < 500 ? 20 : 56, bottom: hasComposer ? 78 : 40 };
}

/** The suggestions share the avatar's outward edge and grow toward the workspace. */
export function compactReplyRoom(area: Size, face: WindowRect, hasFooter: boolean) {
  const inset = 8;
  const above = face.y - inset;
  // The compact composer/advance strip is 32px tall and sits 8px below the face.
  const below = area.height - face.y - face.height - inset - (hasFooter ? 40 : 0);
  const towardRight = face.x + face.width / 2 < area.width / 2;
  return {
    below: below > above,
    height: Math.max(0, Math.max(above, below)),
    width: Math.max(0, area.width - 2 * inset),
    inward: (towardRight ? area.width - face.x : face.x + face.width) - inset,
  };
}

// The first compact layout also saved its home on an ordinary open/close.
// A saved window or a newer record is evidence of a position the learner can restore.
export function restoreCompactAnchor(raw: unknown, hasSavedWindow = false): CompanionAnchor | null {
  if (!raw || typeof raw !== 'object' || !('right' in raw) || !('bottom' in raw)) return null;
  const { right, bottom } = raw;
  if (
    typeof right !== 'number' ||
    typeof bottom !== 'number' ||
    !Number.isFinite(right) ||
    !Number.isFinite(bottom)
  )
    return null;
  if (!hasSavedWindow) {
    const version = 'version' in raw ? raw.version : undefined;
    if (version === undefined && right === COMPANION_RIGHT && bottom === 160) return null;
    if (version === 2 && bottom === 56 && (right === 24 || right === 12)) return null;
  }
  return { right, bottom };
}

function bounded(value: number, low: number, high: number) {
  return Math.max(low, Math.min(value, Math.max(low, high)));
}

/** All rectangles use workbench coordinates. Keep the letter clear of the avatar and its tools,
 * including when dragging to a corner or reading in a short, wide workbench. */
export function placeOpeningLetter(area: Size, face: WindowRect, tools?: WindowRect) {
  const inset = 8;
  const gap = 12;
  const centerX = face.x + face.width / 2;
  const towardRight = centerX < area.width / 2;
  const top = Math.min(face.y, tools?.y ?? face.y);
  const bottom = Math.max(face.y + face.height, tools ? tools.y + tools.height : 0);
  const above = top - gap - inset;
  const below = area.height - bottom - gap - inset;
  const left = Math.min(face.x, tools?.x ?? face.x) - gap;
  const right = Math.max(face.x + face.width, tools ? tools.x + tools.width : 0) + gap;
  const leftRoom = left - inset;
  const rightRoom = area.width - inset - right;
  const beside = Math.max(above, below) < 200 && Math.max(leftRoom, rightRoom) >= 216;
  const side = beside ? 'beside' : above >= below ? 'above' : 'below';
  let minX = inset;
  let maxX = area.width - inset;
  if (beside) {
    if (rightRoom > leftRoom) minX = right;
    else maxX = left;
  }
  const column = (preferred: number) => {
    const width = Math.max(0, Math.min(preferred, maxX - minX));
    const x = bounded(towardRight ? centerX : centerX - width, minX, maxX - width);
    return { width, left: x - face.x };
  };
  // For "above" the edge is the bottom of the letter; for "below" and "beside" it is the top.
  const edge = side === 'above' ? top - gap : side === 'below' ? bottom + gap : inset;
  const height = side === 'beside' ? area.height - 2 * inset : side === 'above' ? above : below;
  return {
    side,
    edge: edge - face.y,
    maxHeight: Math.max(0, height),
    sealed: column(216),
    open: column(400),
  };
}

export function companionFaceSize(area: Size) {
  return Math.max(1, Math.min(area.width < 500 ? 56 : COMPANION_SIZE, area.width, area.height));
}

function boundFace(area: Size, face: Point, size: number): Point {
  const marginX = Math.min(INSET, (area.width - size) / 2);
  const marginY = Math.min(INSET, (area.height - size) / 2);
  return {
    x: bounded(face.x, marginX, area.width - marginX - size),
    y: bounded(face.y, marginY, area.height - marginY - size),
  };
}

// A small dead band keeps touch jitter at a midpoint from reversing the attachment.
function cornerAt(area: Size, center: Point, previous?: Corner): Corner {
  const dx = center.x - area.width / 2;
  const dy = center.y - area.height / 2;
  return {
    horizontal: previous && Math.abs(dx) <= 14 ? previous.horizontal : dx < 0 ? 'left' : 'right',
    vertical: previous && Math.abs(dy) <= 14 ? previous.vertical : dy < 0 ? 'top' : 'bottom',
  };
}

function centered(face: Point, size: number) {
  return { x: face.x + size / 2, y: face.y + size / 2 };
}

function withAnchor(area: Size, pane: WindowRect, face: Point, preferred: Size, corner: Corner) {
  const size = companionFaceSize(area);
  return {
    pane,
    face,
    size,
    preferred: { width: preferred.width, height: preferred.height },
    corner,
    area,
    anchor: { right: area.width - face.x - size, bottom: area.height - face.y - size },
  };
}

export type CompanionLayout = ReturnType<typeof withAnchor>;

export function restoreCompanionWindow(
  area: Size,
  saved: WindowRect | null,
  anchor: CompanionAnchor | null,
) {
  if (saved && anchor) {
    const size = companionFaceSize(area);
    const face = { x: area.width - size - anchor.right, y: area.height - size - anchor.bottom };
    const remembered: Corner = {
      horizontal: saved.x >= face.x ? 'left' : 'right',
      vertical: saved.y >= face.y ? 'top' : 'bottom',
    };
    const restored = placeWindowCompanion(area, saved, saved, remembered, face);
    // A title or resize gesture may have chosen a different exterior corner under tight bounds.
    if (Math.abs(restored.face.x - face.x) <= 1 && Math.abs(restored.face.y - face.y) <= 1)
      return restored;
    return placeCompanionWindow(area, saved, anchor, remembered);
  }
  return placeCompanionWindow(area, saved, anchor);
}

/** The face is the handle: only its own bounds constrain its path across the workbench. */
export function placeCompanionWindow(
  area: Size,
  previous: WindowRect | null,
  anchor: CompanionAnchor | null,
  lastCorner?: Corner,
): CompanionLayout {
  const size = companionFaceSize(area);
  // Pre-avatar versions persisted just the pane. Keep its size and position where they fit.
  if (!anchor && previous) return placeWindowCompanion(area, previous, previous);
  const at = anchor ?? companionRestAnchor(area.width);
  const face = boundFace(
    area,
    { x: area.width - size - at.right, y: area.height - size - at.bottom },
    size,
  );
  const corner = cornerAt(area, centered(face, size), lastCorner);
  const preferred = previous ?? DEFAULT_PANE;
  const left = corner.horizontal === 'left';
  const top = corner.vertical === 'top';
  const verticalRoom = top ? area.height - INSET - face.y - size - GAP : face.y - GAP - INSET;
  const horizontalRoom = left ? area.width - INSET - face.x - size - GAP : face.x - GAP - INSET;
  // Short workbenches can put the panel diagonally beside the face near the vertical midpoint.
  const nearMiddle = Math.abs(face.y + size / 2 - area.height / 2) < area.height * 0.2;
  const beside =
    nearMiddle && verticalRoom < Math.min(300, preferred.height) && horizontalRoom >= 304;
  const maxWidth = beside ? horizontalRoom : area.width - 2 * INSET;
  const maxHeight = beside ? area.height - 2 * INSET : verticalRoom;
  const width = Math.max(1, Math.min(Math.max(280, preferred.width), maxWidth));
  const height = Math.max(1, Math.min(Math.max(240, preferred.height), maxHeight));
  const offset = Math.round(size / 3);
  const x = beside
    ? left
      ? face.x + size + GAP
      : face.x - GAP - width
    : left
      ? face.x + offset
      : face.x + size - offset - width;
  const y = beside
    ? top
      ? face.y + offset
      : face.y + size - offset - height
    : top
      ? face.y + size + GAP
      : face.y - GAP - height;
  const pane = {
    x: bounded(x, INSET, area.width - width - INSET),
    y: bounded(y, INSET, area.height - height - INSET),
    width,
    height,
  };
  return withAnchor(area, pane, face, preferred, corner);
}

/** When the title or an edge is held, the pane owns the pointer. Attach the face
 * to its outside corner without moving the title under the learner's hand. */
export function placeWindowCompanion(
  area: Size,
  wanted: WindowRect,
  preferred: Size | null,
  previous?: Corner,
  expectedFace?: Point,
): CompanionLayout {
  const size = companionFaceSize(area);
  const pane = {
    x: wanted.x,
    y: wanted.y,
    width: bounded(wanted.width, 1, area.width - 2 * INSET),
    height: bounded(wanted.height, 1, area.height - 2 * INSET),
  };
  pane.x = bounded(pane.x, INSET, area.width - INSET - pane.width);
  pane.y = bounded(pane.y, INSET, area.height - INSET - pane.height);
  const corner = cornerAt(
    area,
    expectedFace
      ? centered(expectedFace, size)
      : { x: pane.x + pane.width / 2, y: pane.y + pane.height / 2 },
    previous,
  );
  const rail = size + GAP;
  const above = pane.y - INSET;
  const below = area.height - INSET - pane.y - pane.height;
  const left = pane.x - INSET;
  const right = area.width - INSET - pane.x - pane.width;
  const beside = Math.max(above, below) < rail && Math.max(left, right) >= rail;
  const offset = Math.round(size / 3);
  let face: Point;
  if (beside) {
    if (left < rail) corner.horizontal = 'right';
    if (right < rail) corner.horizontal = 'left';
    face = {
      x: corner.horizontal === 'left' ? pane.x - rail : pane.x + pane.width + GAP,
      y: corner.vertical === 'top' ? pane.y - offset : pane.y + pane.height - size + offset,
    };
  } else {
    if (above < rail && below >= rail) corner.vertical = 'bottom';
    if (below < rail && above >= rail) corner.vertical = 'top';
    // If an almost-full pane has no exterior edge free, reserve just the space for the face.
    pane.height = Math.min(pane.height, Math.max(1, area.height - rail - 2 * INSET));
    pane.y =
      corner.vertical === 'top'
        ? bounded(pane.y, INSET + rail, area.height - INSET - pane.height)
        : bounded(pane.y, INSET, area.height - INSET - rail - pane.height);
    face = {
      x: corner.horizontal === 'left' ? pane.x - offset : pane.x + pane.width - size + offset,
      y: corner.vertical === 'top' ? pane.y - rail : pane.y + pane.height + GAP,
    };
  }
  return withAnchor(area, pane, boundFace(area, face, size), preferred ?? pane, corner);
}

// Keep the ungrabbed edges stationary at the viewport inset and when the last
// exterior space for the face is reached.
export function resizeCompanionWindow(
  area: Size,
  proposed: WindowRect,
  start: CompanionLayout,
  edge: string,
) {
  const old = start.pane;
  let left = Math.max(INSET, edge.includes('w') ? proposed.x : old.x);
  let top = Math.max(INSET, edge.includes('n') ? proposed.y : old.y);
  let right = Math.min(
    area.width - INSET,
    edge.includes('e') ? proposed.x + proposed.width : old.x + old.width,
  );
  let bottom = Math.min(
    area.height - INSET,
    edge.includes('s') ? proposed.y + proposed.height : old.y + old.height,
  );
  const rail = companionFaceSize(area) + GAP;
  const availableRoom = Math.max(left, top, area.width - right, area.height - bottom) - INSET;
  if (availableRoom < rail) {
    if (edge.includes('n') && start.face.y + start.size <= old.y) top = INSET + rail;
    else if (edge.includes('s') && start.face.y >= old.y + old.height)
      bottom = area.height - INSET - rail;
    else if (edge.includes('w') && start.face.x + start.size <= old.x) left = INSET + rail;
    else if (edge.includes('e') && start.face.x >= old.x + old.width)
      right = area.width - INSET - rail;
  }
  return placeWindowCompanion(
    area,
    { x: left, y: top, width: right - left, height: bottom - top },
    null,
    start.corner,
    start.face,
  );
}

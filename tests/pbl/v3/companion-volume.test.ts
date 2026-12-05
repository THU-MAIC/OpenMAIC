// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { VolumeControl } from '@/components/canvas/volume-control';
import { placeCompanionVolume } from '@/components/scene-renderers/pbl/v3/companion-volume';

vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function box(node: Element, x: number, y: number, width: number, height: number) {
  Object.defineProperties(node, {
    offsetWidth: { value: width, configurable: true },
    offsetHeight: { value: height, configurable: true },
    getBoundingClientRect: {
      value: () => ({ left: x, top: y, right: x + width, bottom: y + height, width, height }),
      configurable: true,
    },
  });
}

it.each([
  { width: 390, speakerX: 244, y: 290, crowded: false },
  { width: 375, speakerX: 108, y: 14, crowded: false },
  { width: 375, speakerX: 262, y: 12, crowded: true },
])(
  'keeps the vertical level attached to the speaker at y=$y, with crowded=$crowded',
  async ({ width, speakerX, y, crowded }) => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.useFakeTimers();
    const area = document.createElement('div');
    area.setAttribute('data-companion-content', '');
    document.body.append(area);
    box(area, 0, 0, width, 600);
    const root = createRoot(area);
    try {
      await act(async () =>
        root.render(
          createElement(
            'div',
            { className: 'pbl-compact-companion' },
            createElement('div', { className: 'pbl-compact-actions' }),
            createElement('div', { className: 'pbl-avatar-composer' }),
            createElement(
              'div',
              { className: 'pbl-audio-orbit' },
              createElement('button'),
              createElement(VolumeControl, {
                muted: false,
                volume: 0.5,
                onToggleMute() {},
                side: 'top',
                positionPopover(control, popup, cross) {
                  box(control, speakerX, y, 29, 29);
                  const panel = popup.firstElementChild as HTMLElement;
                  box(panel, 0, 0, 38, 104);
                  return placeCompanionVolume(control, popup, cross);
                },
              }),
            ),
          ),
        ),
      );
      if (crowded) {
        box(area.querySelector('.pbl-compact-actions')!, 70, 6, 184, 58);
        box(area.querySelector('.pbl-audio-orbit > button')!, 294, 12, 29, 29);
        box(area.querySelector('.pbl-avatar-composer')!, 6, 68, 310, 36);
      }
      const control = area.querySelector<HTMLElement>('[data-toolbar-control="volume"]')!;
      await act(async () => control.querySelector('button')!.focus());
      const popup = control.querySelector<HTMLElement>('[data-compact-volume]')!;
      expect(popup.classList.contains('-translate-y-1/2')).toBe(false);
      const left = speakerX + parseFloat(popup.style.left),
        size = 38;
      expect(popup.hasAttribute('inert')).toBe(false);
      expect(left).toBeGreaterThanOrEqual(5);
      expect(left + size).toBeLessThanOrEqual(width - 5);
      if (crowded) {
        expect(parseFloat(popup.style.top) + y).toBe(109);
        // A slow pointer can cross the occupied rows without an invisible element blocking them.
        await act(async () => {
          control.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: area }));
          area.dispatchEvent(
            new MouseEvent('pointermove', { bubbles: true, clientX: speakerX, clientY: 72 }),
          );
          vi.advanceTimersByTime(500);
        });
        expect(popup.hasAttribute('inert')).toBe(false);
      } else {
        expect(left + size / 2).toBe(speakerX + 29 / 2);
        expect(parseFloat(popup.style.top)).toBe(y > 104 ? -109 : 34);
      }
      await act(async () => popup.querySelector('input')!.focus());
      expect(document.activeElement).toBe(popup.querySelector('input'));
    } finally {
      await act(async () => root.unmount());
      area.remove();
    }
  },
);

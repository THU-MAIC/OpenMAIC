// @vitest-environment jsdom
import { act, createElement, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  CompanionOpeningLetter,
  type OpeningLetterPhase,
} from '@/components/scene-renderers/pbl/v3/companion-opening-letter';

vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function fixture(animateArrival = true) {
  const page = document.createElement('main');
  document.body.append(page);
  const root = createRoot(page);
  const onReceive = vi.fn(),
    onStart = vi.fn(),
    onReturned = vi.fn(),
    onArrived = vi.fn();
  let setPhase!: (phase: OpeningLetterPhase) => void;
  function Lesson() {
    const [phase, update] = useState<OpeningLetterPhase>('sealed');
    useEffect(() => {
      setPhase = update;
    }, [update]);
    return createElement(
      'div',
      null,
      createElement('input', { 'aria-label': 'IDE' }),
      createElement(CompanionOpeningLetter, {
        phase,
        animateArrival,
        onArrived: () => onArrived(),
        projectTitle: 'Repair the wheel',
        roleName: 'Tutor',
        overview: createElement(
          'section',
          { id: 'pbl-project-overview' },
          createElement('button', { onClick: onStart, disabled: phase === 'returning' }, 'Start'),
        ),
        onReceive: () => {
          onReceive();
          update('open');
        },
        onReturned,
      }),
    );
  }
  await act(async () => root.render(createElement(Lesson)));
  return {
    page,
    onReceive,
    onStart,
    onReturned,
    onArrived,
    envelope: () => page.querySelector<HTMLButtonElement>('[data-testid="pbl-opening-envelope"]')!,
    sheet: () => page.querySelector<HTMLDivElement>('[data-testid="pbl-opening-paper"]'),
    rerender: () => act(async () => root.render(createElement(Lesson))),
    switchTo: (phase: OpeningLetterPhase) => act(async () => setPhase(phase)),
    cleanup: async () => {
      await act(async () => root.unmount());
      page.remove();
    },
  };
}

it('stays sealed through sustained hover and opens the original overview without starting the project', async () => {
  const f = await fixture();
  try {
    const button = f.envelope(),
      input = f.page.querySelector('input')!;
    button.focus();
    expect(button.getAttribute('aria-label')).toContain('Repair the wheel');
    expect(button.querySelector('strong')?.textContent).toBe('pblV3.overview.title');
    expect(button.textContent).toContain('pblV3.assistant.openLetter');
    expect(f.sheet()).toBeNull();
    expect(f.onArrived).not.toHaveBeenCalled();
    await act(async () => {
      // Layout movement and even a pointer movement during delivery leave the cover sealed.
      button.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
      vi.advanceTimersByTime(1700);
      button.querySelector('.pbl-opening-arrival')!.dispatchEvent(
        Object.assign(new Event('animationend', { bubbles: true }), {
          animationName: 'pbl-opening-deliver',
        }),
      );
      vi.advanceTimersByTime(500);
    });
    expect(f.onReceive).not.toHaveBeenCalled();
    expect(f.onArrived).toHaveBeenCalledOnce();
    await act(async () => {
      button.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: input }));
      vi.advanceTimersByTime(300);
    });
    expect(f.onReceive).not.toHaveBeenCalled();
    await act(async () => {
      button.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
      vi.advanceTimersByTime(340);
    });
    expect(f.onReceive).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(f.onReceive).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(f.sheet());
    expect(f.sheet()?.querySelector('#pbl-project-overview')).toBeTruthy();
    expect(f.sheet()!.children).toHaveLength(1);
    expect(f.sheet()?.textContent).not.toContain('pblV3.assistant.avatarHint');
    expect(f.sheet()!.parentElement!.hasAttribute('data-unfolding')).toBe(true);
    expect(f.onStart).not.toHaveBeenCalled();
    await act(async () => f.sheet()!.querySelector('button')!.click());
    expect(f.onStart).toHaveBeenCalledOnce();
  } finally {
    await f.cleanup();
  }
});

it('keeps the focused envelope sealed until native activation, then moves focus to the original overview', async () => {
  const f = await fixture();
  try {
    const button = f.envelope();
    await act(async () => button.focus());
    expect(document.activeElement).toBe(button);
    expect(f.sheet()).toBeNull();
    expect(f.onReceive).not.toHaveBeenCalled();
    // Enter and Space on a native button both produce a click without a pointer.
    await act(async () => button.click());
    expect(document.activeElement).toBe(f.sheet());
    await f.switchTo('sealed');
    await act(async () => {
      const touch = new MouseEvent('pointermove', { bubbles: true });
      Object.defineProperty(touch, 'pointerType', { value: 'touch' });
      f.envelope().dispatchEvent(touch);
      vi.advanceTimersByTime(400);
    });
    expect(f.onReceive).toHaveBeenCalledTimes(1);
    await act(async () =>
      f
        .envelope()
        .querySelector('.pbl-opening-envelope-face')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })),
    );
    expect(f.onReceive).toHaveBeenCalledTimes(2);
    expect(f.onStart).not.toHaveBeenCalled();
  } finally {
    await f.cleanup();
  }
});

it('keeps the original sheet inert through return, cancels on reopening and completes reduced motion immediately', async () => {
  const f = await fixture();
  try {
    await f.switchTo('open');
    const original = f.sheet()!.querySelector('#pbl-project-overview');
    expect(f.sheet()!.parentElement!.hasAttribute('data-unfolding')).toBe(false);
    await f.switchTo('returning');
    expect(original!.closest('[inert]')).toBeTruthy();
    expect(f.sheet()!.querySelector('#pbl-project-overview')).toBe(original);
    await f.switchTo('open');
    await act(async () => vi.advanceTimersByTime(400));
    expect(f.onReturned).not.toHaveBeenCalled();
    expect(f.sheet()!.closest('[inert]')).toBeNull();
    await f.switchTo('returning');
    await act(async () => vi.advanceTimersByTime(320));
    expect(f.onReturned).not.toHaveBeenCalled();
    const end = (name: string) =>
      Object.assign(new Event('animationend', { bubbles: true }), { animationName: name });
    const root = f.sheet()!.parentElement!;
    await act(async () => {
      root.dispatchEvent(end('pbl-opening-sway'));
      f.sheet()!.dispatchEvent(end('pbl-opening-return'));
    });
    expect(f.onReturned).not.toHaveBeenCalled();
    await act(async () => {
      root.dispatchEvent(end('pbl-opening-return'));
      vi.advanceTimersByTime(900);
    });
    expect(f.onReturned).toHaveBeenCalledTimes(1);
    await f.switchTo('open');
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    await f.switchTo('returning');
    await act(async () => vi.advanceTimersByTime(0));
    expect(f.onReturned).toHaveBeenCalledTimes(2);
  } finally {
    await f.cleanup();
  }
});

it('opens a remembered static envelope on activation and retains the original overview as its only content', async () => {
  const f = await fixture(false);
  try {
    expect(f.envelope().hasAttribute('data-fly')).toBe(false);
    expect(f.envelope().querySelector('.pbl-letter-guide[aria-hidden="true"]')).not.toBeNull();
    expect(f.onArrived).toHaveBeenCalledOnce();
    await act(async () => {
      f.envelope().dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
      vi.advanceTimersByTime(160);
    });
    await f.rerender(); // Host snapshots supply fresh callbacks during the dwell.
    await act(async () => vi.advanceTimersByTime(180));
    expect(f.onReceive).not.toHaveBeenCalled();
    await act(async () => f.envelope().click());
    expect(f.onReceive).toHaveBeenCalledOnce();
    expect(f.sheet()?.firstElementChild?.id).toBe('pbl-project-overview');
  } finally {
    await f.cleanup();
  }
});

it('counts only a visible delivery and ignores decorative animation events', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const f = await fixture();
  try {
    const button = f.envelope();
    const arrival = button.querySelector('.pbl-opening-arrival')!;
    const end = (name: string) =>
      Object.assign(new Event('animationend', { bubbles: true }), { animationName: name });
    expect(button.hasAttribute('data-paused')).toBe(true);
    arrival.dispatchEvent(end('pbl-opening-deliver'));
    expect(f.onArrived).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(button.hasAttribute('data-paused')).toBe(false);
    arrival.firstElementChild!.dispatchEvent(end('pbl-opening-deliver'));
    arrival.dispatchEvent(end('pbl-opening-sway'));
    expect(f.onArrived).not.toHaveBeenCalled();
    arrival.dispatchEvent(end('pbl-opening-deliver'));
    arrival.dispatchEvent(end('pbl-opening-deliver'));
    expect(f.onArrived).toHaveBeenCalledOnce();
  } finally {
    visibility.mockRestore();
    await f.cleanup();
  }
});

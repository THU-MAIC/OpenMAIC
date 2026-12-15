// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  CompanionIndicator,
  CompactCompanionIndicator,
} from '@/components/scene-renderers/pbl/v3/companion-indicator';
import { placeCompanionTooltip } from '@/components/scene-renderers/pbl/v3/companion-tooltip';
import type { CompanionActivity } from '@/components/scene-renderers/pbl/v3/companion-activity';
import en from '@/lib/i18n/locales/en-US.json';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, { name = '' }: { name?: string } = {}) => {
      const terms: Record<string, string> = key.startsWith('pblV3.compactActivity.')
        ? en.pblV3.compactActivity
        : en.pblV3.assistant;
      return terms[key.split('.').at(-1)!].replace('{{name}}', name);
    },
  }),
}));

it('uses one badge and describes simultaneous activity on the avatar, then relinquishes its description at rest', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = async (
    activity: CompanionActivity,
    fallback?: { kind: 'failed'; label: string },
  ) => {
    await act(async () => {
      root.render(
        createElement(
          'button',
          { className: 'pbl-avatar-face', 'aria-describedby': 'stage' },
          createElement(CompanionIndicator, { activity, roleName: 'Tutor', fallback }),
        ),
      );
    });
  };
  const badge = () => container.querySelector('[data-testid="pbl-companion-indicator"]');
  const tooltip = () => container.querySelector('[role="tooltip"]');
  try {
    const failure = { kind: 'failed', label: 'Test failed' } as const;
    await render({ model: 'thinking', narration: 'speaking' }, failure);
    expect(container.querySelectorAll('[data-activity]')).toHaveLength(1);
    expect(badge()?.getAttribute('data-activity')).toBe('speaking');
    expect(tooltip()?.textContent).toContain('Tutor is reading aloud');
    expect(tooltip()?.textContent).toContain('Tutor is thinking');
    expect(container.firstElementChild?.getAttribute('aria-describedby')).toBe(
      `stage ${tooltip()?.id}`,
    );

    await render({ model: 'replying', narration: 'speaking' });
    expect(tooltip()?.textContent).toBe('Tutor is reading aloud');
    await render({ model: 'replying', narration: 'paused' });
    expect(tooltip()?.textContent).toContain('Tutor is replying');
    await render({ model: null, narration: null }, failure);
    expect(badge()?.getAttribute('data-activity')).toBe('failed');
    expect(tooltip()?.textContent).toBe('Test failed');
    await render({ model: null, narration: null });
    expect(badge()).toBeNull();
    expect(tooltip()).toBeNull();
    expect(container.firstElementChild?.getAttribute('aria-describedby')).toBe('stage');
  } finally {
    await act(async () => root.unmount());
  }
});

it('opens a floating face tooltip inward at both top corners of an inset work area', async () => {
  const area = document.createElement('div');
  area.setAttribute('data-companion-area', '');
  vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(120, 180, 450, 360));
  const root = createRoot(area);
  try {
    await act(async () => {
      root.render(
        createElement(
          'div',
          { className: 'pbl-floating-face' },
          createElement('button', { className: 'pbl-avatar-face' }),
          createElement(CompanionIndicator, {
            activity: { model: 'replying', narration: null },
            roleName: 'Tutor',
          }),
        ),
      );
    });
    const face = area.querySelector('button')!;
    const tip = area.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(face.getAttribute('aria-describedby')).toBe(tip.id);
    Object.defineProperties(tip, { offsetWidth: { value: 180 }, offsetHeight: { value: 36 } });
    const bounds = vi.spyOn(face, 'getBoundingClientRect');
    bounds.mockReturnValue(new DOMRect(128, 184, 60, 60));
    face.dispatchEvent(new Event('focus'));
    expect(tip.style.left).toBe('66px');
    expect(tip.style.top).toBe('12px');
    bounds.mockReturnValue(new DOMRect(500, 184, 60, 60));
    face.dispatchEvent(new Event('pointerup'));
    await new Promise(requestAnimationFrame);
    expect(tip.style.left).toBe('-186px');
    expect(tip.style.top).toBe('12px');
    bounds.mockReturnValue(new DOMRect(500, 470, 60, 60));
    area.querySelector('.pbl-floating-face')!.dispatchEvent(new Event('pointerenter'));
    expect(tip.style.left).toBe('-116px');
    expect(tip.style.top).toBe('-42px');
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps the compact stage tooltip clear of the audio controls and question field', () => {
  const area = document.createElement('div');
  area.setAttribute('data-companion-area', '');
  area.innerHTML = `
    <div class="pbl-compact-companion" data-facing="right">
      <button class="pbl-avatar-face"></button>
      <span class="pbl-stage-ring-tip" role="tooltip">2/4 · Plan</span>
      <span class="pbl-compact-ribbon"></span>
      <div class="pbl-audio-orbit"><button></button></div>
      <div class="pbl-avatar-composer" data-expanded="false"></div>
    </div>`;
  vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(120, 180, 450, 360));
  const face = area.querySelector<HTMLElement>('.pbl-avatar-face')!;
  const tip = area.querySelector<HTMLElement>('[role="tooltip"]')!;
  const input = area.querySelector<HTMLElement>('.pbl-avatar-composer')!;
  const faceRect = vi.spyOn(face, 'getBoundingClientRect');
  const inputRect = vi.spyOn(input, 'getBoundingClientRect');
  const toolRect = vi.spyOn(
    area.querySelector('.pbl-audio-orbit button')!,
    'getBoundingClientRect',
  );
  Object.defineProperties(tip, { offsetWidth: { value: 120 }, offsetHeight: { value: 32 } });
  const place = (viewportInset?: number) => {
    placeCompanionTooltip(face, tip, viewportInset);
    return [tip.style.left, tip.style.top];
  };
  faceRect.mockReturnValue(new DOMRect(128, 184, 60, 60));
  inputRect.mockReturnValue(new DOMRect(128, 249, 60, 32));
  toolRect.mockReturnValue(new DOMRect(196, 213, 29, 29));
  expect(place()).toEqual(['68px', '65px']);

  area.querySelector<HTMLElement>('.pbl-compact-companion')!.dataset.facing = 'left';
  faceRect.mockReturnValue(new DOMRect(500, 184, 60, 60));
  inputRect.mockReturnValue(new DOMRect(500, 249, 60, 32));
  toolRect.mockReturnValue(new DOMRect(451, 213, 29, 29));
  expect(place()).toEqual(['-128px', '65px']);

  // A tall orbit or expanded input occupies the spot below the face.
  toolRect.mockReturnValue(new DOMRect(451, 230, 29, 29));
  expect(place()[1]).toBe('103px');
  input.dataset.expanded = 'true';
  inputRect.mockReturnValue(new DOMRect(250, 249, 310, 32));
  expect(place()[1]).toBe('103px');
  input.remove();
  expect(place()[1]).toBe('66px');

  // When inspection opens over an adjacent action list, clear its top edge as well.
  faceRect.mockReturnValue(new DOMRect(500, 450, 56, 56));
  toolRect.mockReturnValue(new DOMRect(375, 404, 117, 63));
  expect(place()[1]).toBe('-84px');

  // A wrapped status line can project above the face even with its audio controls hidden.
  toolRect.mockReturnValue(new DOMRect());
  const ribbon = new DOMRect(350, 438, 145, 80);
  vi.spyOn(area.querySelector('.pbl-compact-ribbon')!, 'getBoundingClientRect').mockReturnValue(
    ribbon,
  );
  place();
  const tipBottom = face.getBoundingClientRect().top + parseFloat(tip.style.top) + tip.offsetHeight;
  expect(tipBottom).toBeLessThanOrEqual(ribbon.top - 6);

  const page = vi.spyOn(document.documentElement, 'getBoundingClientRect');
  try {
    page.mockReturnValue(new DOMRect(0, 0, 550, 768));
    const tipRight = () =>
      face.getBoundingClientRect().left + parseFloat(tip.style.left) + tip.offsetWidth;
    place();
    expect(tipRight()).toBe(550 - 6);
    place(12);
    expect(tipRight() + 8).toBeLessThanOrEqual(550);
  } finally {
    page.mockRestore();
  }
});

it('shows a read-only model badge until sound plays and offers resume when paused', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const toggle = vi.fn();
  const open = vi.fn();
  const render = (activity: CompanionActivity) =>
    act(async () =>
      root.render(
        createElement(
          'div',
          { className: 'pbl-face-tools' },
          createElement('button', { className: 'pbl-avatar-face', onClick: open }),
          createElement(CompactCompanionIndicator, { activity, onToggle: toggle }),
        ),
      ),
    );
  const transport = () =>
    container.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-playback"]');
  const caption = () => container.querySelector('[data-testid="pbl-companion-indicator"]');
  try {
    await render({ model: 'thinking', narration: null });
    const shell = caption()!;
    const announcement = container.querySelector('[role="status"]')!;
    expect(shell.closest('button')).toBeNull();
    expect(announcement.getAttribute('aria-live')).toBe('polite');
    expect(announcement.getAttribute('aria-atomic')).toBe('true');
    expect(transport()).toBeNull();
    expect(container.querySelector('.pbl-compact-readout [class*="ellipsis"]')).toBeTruthy();
    expect(announcement.textContent).toBe('Thinking');
    await render({ model: 'replying', narration: null });
    expect(caption()).toBe(shell);
    expect(announcement.textContent).toBe('Replying');
    expect(transport()).toBeNull();
    await render({ model: 'processing', narration: null });
    expect(transport()).toBeNull();
    await render({ model: 'replying', narration: 'speaking' });
    const control = transport()!;
    expect(control.closest('.pbl-avatar-face')).toBeNull();
    expect(control.dataset.playback).toBe('speaking');
    expect(container.querySelectorAll('.pbl-activity-wave')).toHaveLength(1);
    expect(container.querySelector('.pbl-compact-status svg')).toBeNull();
    expect(announcement.textContent).toBe('Reading aloud');
    control.click();
    await render({ model: 'replying', narration: 'paused' });
    expect(caption()).toBe(shell);
    expect(transport()).toBe(control);
    expect(control.dataset.playback).toBe('paused');
    expect(control.querySelector('.pbl-activity-wave')).toBeNull();
    expect(control.querySelector('svg.lucide-play')).toBeTruthy();
    expect(announcement.textContent).toBe('Lesson paused · Replying');
    expect(control.getAttribute('aria-label')).toBe('Resume lesson playback');
    control.click();
    expect(toggle).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();

    await render({ model: null, narration: 'speaking' });
    expect(caption()).toBe(shell);
    expect(announcement.textContent).toBe('Reading aloud');
    const finalWords = announcement.firstChild;
    await render({ model: null, narration: 'speaking' });
    expect(announcement.firstChild).toBe(finalWords);
    await render({ model: null, narration: null });
    expect(announcement.textContent).toBe('');
    expect(container.querySelector('.pbl-compact-activity')?.hasAttribute('inert')).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps narration recovery and a pending decision independently operable on the ribbon', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const retry = vi.fn();
  const open = vi.fn();
  const toggle = vi.fn();
  try {
    await act(async () =>
      root.render(
        createElement(CompactCompanionIndicator, {
          activity: { model: 'replying', narration: null },
          onToggle: toggle,
          onRetry: retry,
          decision: { label: 'Fill in decisions', open },
        }),
      ),
    );
    const ribbon = container.querySelector('.pbl-compact-ribbon')!;
    const resume = ribbon.querySelector<HTMLButtonElement>('[data-testid="pbl-narration-retry"]')!;
    const decision = ribbon.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-task"]')!;
    expect(resume.closest('[hidden], [inert], button button')).toBeNull();
    expect(decision.closest('[hidden], [inert], button button')).toBeNull();
    expect(container.querySelector('[data-testid="pbl-companion-playback"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Narration interrupted · Replying',
    );
    resume.click();
    expect(retry).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    decision.click();
    expect(open).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledOnce();
    expect(toggle).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('reserves room for the wrapped toolbar beside the avatar and its composer', async () => {
  const height = vi
    .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
    .mockImplementation(function (this: HTMLElement) {
      return this.matches('.pbl-face-tools') ? 56 : 80;
    });
  const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(120);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(
          'div',
          { className: 'pbl-compact-companion', 'data-tools-near-top': '' },
          createElement(
            'div',
            { className: 'pbl-face-tools' },
            createElement(CompactCompanionIndicator, {
              activity: { model: 'replying', narration: null },
              onToggle() {},
              audio: createElement('button', { 'aria-label': 'Speed' }),
            }),
          ),
        ),
      ),
    );
    const companion = container.firstElementChild as HTMLElement;
    const handle = companion.querySelector('[data-pbl-tour="companion-handle"]')!;
    expect(handle.querySelector('[aria-label="Speed"]')).not.toBeNull();
    expect(companion.style.getPropertyValue('--pbl-ribbon-reach')).toBe('52px');
  } finally {
    await act(async () => root.unmount());
    height.mockRestore();
    width.mockRestore();
  }
});

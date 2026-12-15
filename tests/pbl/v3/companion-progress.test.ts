// @vitest-environment jsdom
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CompanionFace } from '@/components/scene-renderers/pbl/v3/companion';
import type { LearningView } from '@/lib/pbl/v3/types';

vi.mock('@/lib/hooks/use-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it.each([false, true])(
  'keeps stage inspection independent of the avatar in expanded=%s',
  async (expanded) => {
    const view = {
      role: 'discussion',
      state: {
        journey: 'four-stage',
        position: { milestoneIndex: 0, stageIndex: 1 },
        milestones: [{ status: 'active', completedStageIndexes: [0] }],
      },
      milestones: [{ stages: ['decide', 'plan', 'implement', 'accept'] }],
    } as unknown as LearningView;
    const host = document.createElement('div');
    const root = createRoot(host);
    const toggle = vi.fn();
    const indicator = createRef<HTMLSpanElement>();
    vi.useFakeTimers();
    try {
      await act(async () =>
        root.render(
          createElement(CompanionFace, {
            view,
            expanded,
            onToggle: toggle,
            indicatorRef: expanded ? indicator : undefined,
          }),
        ),
      );
      const ring = host.querySelector<SVGSVGElement>('[data-testid="pbl-companion-progress"]')!;
      const face = host.querySelector<HTMLButtonElement>('[data-testid="pbl-companion-avatar"]')!;
      expect(face.querySelector('img')?.getAttribute('src')).toBe('/avatars/teacher.png');
      expect(ring.querySelectorAll('path')).toHaveLength(4);
      expect(ring.closest('button')).toBeNull();
      expect(face.classList.contains('cursor-grab')).toBe(true);
      expect(
        [...ring.querySelectorAll('path')].every((path) =>
          path.classList.contains('cursor-pointer'),
        ),
      ).toBe(true);
      if (expanded) {
        expect(indicator.current?.closest('button')).toBeNull();
        expect(ring.nextElementSibling).toBe(indicator.current);
      }
      expect(ring.getAttribute('aria-label')).toContain('2/4');
      const arc = ring.querySelectorAll('path')[2];
      await act(async () => {
        arc.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        vi.advanceTimersByTime(160);
        arc.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(host.querySelector('[role="tooltip"]')?.textContent).toContain('3/4');
      expect(toggle).not.toHaveBeenCalled();
      face.click();
      expect(toggle).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  },
);

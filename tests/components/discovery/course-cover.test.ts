// @vitest-environment jsdom
import type { Slide } from '@openmaic/dsl';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { CourseCover } from '@/components/discovery/course-cover';
import type { CourseCoverScene, CourseThumbnail } from '@/lib/utils/course-cover';
import {
  QUIZ_QUESTION,
  interactiveScene,
  pblScene,
  quizScene,
} from '../../helpers/thumbnail-scenes';

// The canvas renderer is heavy and reads the media store. What matters here is
// which slide a slide cover hands it.
vi.mock('@/components/slide-renderer/SlideThumbnail', async () => {
  const { createElement } = await import('react');
  return {
    SlideThumbnail: (props: { slide: { id: string }; size?: number; visible?: boolean }) =>
      createElement('div', {
        'data-testid': 'slide-thumbnail',
        'data-slide': props.slide.id,
        'data-size': props.size,
        'data-visible': String(props.visible),
      }),
  };
});

const COVER_WIDTH = 280;

type Frame = Omit<Parameters<typeof CourseCover>[0], 'cover' | 'size'>;

/** A course's cover in a cover box {@link COVER_WIDTH} wide. */
function render(cover: CourseThumbnail, frame: Frame = {}): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    createElement(CourseCover, { cover, size: COVER_WIDTH, ...frame }),
  );
  return host;
}

const slideCover: CourseThumbnail = {
  kind: 'slide',
  slide: {
    id: 'cover-slide',
    viewportSize: 1000,
    viewportRatio: 0.5625,
    elements: [],
  } as unknown as Slide,
};

const sceneCover = (scene: CourseCoverScene): CourseThumbnail => ({ kind: 'scene', scene });

const quizCover = () => sceneCover(quizScene([QUIZ_QUESTION]) as CourseCoverScene);
const interactiveCover = () => sceneCover(interactiveScene() as CourseCoverScene);
const pblCover = () =>
  sceneCover(pblScene({ projectV2: { title: 'Water quality survey' } }) as CourseCoverScene);

const cover = (host: HTMLElement) => host.querySelector('[data-testid="course-cover"]')!;

describe('CourseCover', () => {
  it("draws a slide cover from the prepared slide, into the cover box's width", () => {
    const host = render(slideCover);

    expect(cover(host).getAttribute('data-cover-type')).toBe('slide');
    const canvas = cover(host).querySelector('[data-testid="slide-thumbnail"]')!;
    expect(canvas.getAttribute('data-slide')).toBe('cover-slide');
    expect(canvas.getAttribute('data-size')).toBe(String(COVER_WIDTH));
  });

  it('keeps a slide cover drawn while its card is off screen', () => {
    // A still costs nothing to keep: unmounting it would only flash a
    // placeholder when the card scrolls back.
    const host = render(slideCover, { visible: false });

    expect(
      cover(host).querySelector('[data-testid="slide-thumbnail"]')!.getAttribute('data-visible'),
    ).toBe('true');
  });

  it("draws a scene cover through its scene type's slot, from the scene", () => {
    const covers = { quiz: quizCover(), interactive: interactiveCover(), pbl: pblCover() };
    for (const [type, courseCover] of Object.entries(covers)) {
      const host = render(courseCover);

      expect(cover(host).getAttribute('data-cover-type'), type).toBe(type);
      expect(cover(host).childElementCount, type).toBeGreaterThan(0);
    }
  });

  it("shows a quiz cover's first question", () => {
    expect(cover(render(quizCover())).textContent).toContain(QUIZ_QUESTION.question);
  });

  it("shows a pbl cover's project title", () => {
    expect(cover(render(pblCover())).textContent).toContain('Water quality survey');
  });

  it('draws an interactive cover live, in an inert box', () => {
    const host = render(interactiveCover());

    expect(cover(host).querySelector('[inert] .thumbnail-interactive')).not.toBeNull();
  });

  it('waits for the cover to be on screen before drawing a page live', () => {
    const host = render(interactiveCover(), { visible: false });

    expect(cover(host).querySelector('[inert], .thumbnail-interactive')).toBeNull();
    expect(cover(host).textContent).toContain('The interactive scene');
  });

  it('draws a still that runs nothing when asked, as a folder tile draws its rear covers', () => {
    const host = render(interactiveCover(), { live: false });

    expect(cover(host).querySelector('[inert], .thumbnail-interactive')).toBeNull();
    expect(cover(host).textContent).toContain('The interactive scene');
  });

  it('is text-free when compact', () => {
    expect(cover(render(quizCover(), { compact: true })).textContent).toBe('');
    expect(cover(render(pblCover(), { compact: true })).textContent).toBe('');
    expect(cover(render(interactiveCover(), { compact: true, visible: false })).textContent).toBe(
      '',
    );
  });
});

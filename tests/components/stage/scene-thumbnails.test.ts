// @vitest-environment jsdom
import { SCENE_TYPES } from '@openmaic/dsl';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { SceneThumbnailContent } from '@/components/stage/scene-thumbnail-content';
import { SCENE_THUMBNAILS, SlideSceneThumbnail } from '@/components/stage/scene-thumbnails';
import { mayHoldMath } from '@/components/stage/scene-thumbnails/quiz';
import { QuizMathText } from '@/components/scene-renderers/quiz-math-text';
import type { Scene } from '@/lib/types/stage';
import { renderQuizMathText } from '@/lib/quiz/math-text';
import {
  QUIZ_QUESTION,
  interactiveScene,
  pblScene,
  quizScene,
  SCENE_FIXTURES,
  slideScene,
} from '../../helpers/thumbnail-scenes';

// The canvas renderer is heavy and reads the media store. What matters here is
// which slide the slot hands it, and how.
vi.mock('@/components/slide-renderer/SlideThumbnail', async () => {
  const { createElement } = await import('react');
  return {
    SlideThumbnail: (props: {
      slide: { id: string };
      sceneId?: string;
      size?: number;
      visible?: boolean;
    }) =>
      createElement('div', {
        'data-testid': 'slide-thumbnail',
        'data-slide': props.slide.id,
        'data-scene': props.sceneId,
        'data-size': props.size,
        'data-visible': String(props.visible),
      }),
  };
});

function render(node: ReactNode): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(node);
  return host;
}

/** A scene's thumbnail, rendered through its slot with the given frame. */
function thumbnail(scene: Scene, frame: object = {}): HTMLElement {
  return render(createElement(SceneThumbnailContent, { scene, ...frame }));
}

const tile = (host: HTMLElement) => host.querySelector('[data-testid="scene-thumbnail"]')!;

describe('scene thumbnail slots', () => {
  it('has a slot for every scene type the contract lists', () => {
    // The registry's type says the same at compile time; this holds it to the
    // contract's own list, so a type added to it without a slot fails here too.
    expect(Object.keys(SCENE_THUMBNAILS).sort()).toEqual([...SCENE_TYPES].sort());
    for (const type of SCENE_TYPES) expect(SCENE_THUMBNAILS[type], type).toBeDefined();
  });

  it('pictures a scene of each type through its own slot', () => {
    for (const type of SCENE_TYPES) {
      const host = thumbnail(SCENE_FIXTURES[type]);
      expect(tile(host).getAttribute('data-scene-type'), type).toBe(type);
      expect(tile(host).childElementCount, type).toBeGreaterThan(0);
    }
  });

  it('names a scene type this build does not know, and invents nothing about it', () => {
    // A document's scene types are not validated where they are read, so a name
    // that happens to be inherited from Object is a type like any other: a miss.
    for (const type of ['hologram', 'constructor', 'toString', '__proto__']) {
      const unknown = {
        ...slideScene(),
        type,
        content: { type },
      } as unknown as Scene;

      const host = thumbnail(unknown);

      expect(tile(host).getAttribute('data-scene-type'), type).toBe(type);
      expect(tile(host).textContent, type).toBe(type);
    }
  });
});

describe('the slide slot', () => {
  it("draws a scene's own canvas filling its tile, scoped to the scene for a media retry", () => {
    const canvas = thumbnail(slideScene(), { size: 320 }).querySelector(
      '[data-testid="slide-thumbnail"]',
    )!;

    expect(canvas.getAttribute('data-slide')).toBe('canvas-1');
    expect(canvas.getAttribute('data-scene')).toBe('scene-slide');
    // A measured width is a cover's concern; the canvas fills whatever it is given.
    expect(canvas.getAttribute('data-size')).toBeNull();
  });

  it("draws a course cover's prepared slide into the cover box's width", () => {
    const host = render(
      createElement(SlideSceneThumbnail, {
        slide: { id: 'cover-slide' } as never,
        size: 280,
        visible: false,
      }),
    );
    const canvas = host.querySelector('[data-testid="slide-thumbnail"]')!;

    expect(canvas.getAttribute('data-slide')).toBe('cover-slide');
    expect(canvas.getAttribute('data-size')).toBe('280');
    expect(canvas.getAttribute('data-visible')).toBe('false');
  });

  it('draws nothing for a scene that carries no canvas', () => {
    // A thumbnail is on every card and rail: it must not be what fails over a
    // scene this build cannot read.
    const bare = { ...slideScene(), content: undefined } as unknown as Scene;

    expect(tile(thumbnail(bare)).childElementCount).toBe(0);
  });
});

describe('the quiz slot', () => {
  const question = (overrides: object = {}) => ({ ...QUIZ_QUESTION, ...overrides });

  it('shows the first question and the options to pick from', () => {
    const text = thumbnail(
      quizScene([question({ question: '  Which planet is the hottest?  ' })]),
    ).textContent!;

    expect(text).toContain('Which planet is the hottest?');
    for (const part of ['A', 'Venus', 'B', 'Earth', 'C', 'Mars']) expect(text).toContain(part);
  });

  it('shows the first question that has text, skipping a placeholder', () => {
    const text = thumbnail(quizScene([question({ question: '   ' }), question()])).textContent!;

    expect(text).toContain(QUIZ_QUESTION.question);
  });

  it('shows the field a text answer goes into, and no options', () => {
    const host = thumbnail(quizScene([question({ type: 'short_answer', options: undefined })]));

    expect(host.textContent).toContain(QUIZ_QUESTION.question);
    expect(host.textContent).not.toContain('Venus');
    expect(host.querySelector('.border-dashed')).not.toBeNull();
  });

  it('shows four options at most', () => {
    const five = {
      ...QUIZ_QUESTION,
      options: [
        ...QUIZ_QUESTION.options,
        { label: 'Jupiter', value: 'D' },
        { label: 'Saturn', value: 'E' },
      ],
    };

    const text = thumbnail(quizScene([five])).textContent!;

    expect(text).toContain('Jupiter');
    expect(text).not.toContain('Saturn');
  });

  it('lists long options one to a row, three at most, where half a row would cut each', () => {
    // A real question's options are sentences, in Chinese above all: two to a row
    // shows a fragment of each, where a list shows the options.
    const listed = thumbnail(
      quizScene([
        question({
          question: '在创作或欣赏“国风”内容时，最难把握的核心要点是什么？',
          options: [
            { label: '使用尽可能生僻且高雅的古文词汇，以显示文化底蕴。', value: 'A' },
            { label: '分寸感，即清楚地知道何时该停、何时该简，避免过度堆砌。', value: 'B' },
            { label: '完全模仿古代格律诗的平仄与字数，确保形式上的绝对严谨。', value: 'C' },
            { label: '引用最经典、最著名的古诗词名句，以增强作品的权威感。', value: 'D' },
          ],
        }),
      ]),
    );
    const labels = [...listed.querySelectorAll('[aria-hidden="true"] .truncate')].map(
      (label) => label.textContent,
    );

    expect(labels).toHaveLength(3);
    expect(labels[0]).toContain('使用尽可能生僻且高雅的古文词汇');
    expect(labels[2]).toContain('完全模仿古代格律诗的平仄与字数');
    expect(listed.querySelector('[aria-hidden="true"] .grid-cols-2')).toBeNull();
  });

  it('moves the options to a list when one label is too long for half a row', () => {
    const oneLong = question({
      options: [
        ...QUIZ_QUESTION.options.slice(0, 2),
        { label: 'The planet with the thickest atmosphere of them all', value: 'C' },
      ],
    });
    // Every option is a whole row: a list of mixed rows would read as two lists.
    expect(
      thumbnail(quizScene([oneLong])).querySelector('[aria-hidden="true"] .grid-cols-2'),
    ).toBeNull();
  });

  it('badges an option by its position when its key is too long to be one', () => {
    const text = thumbnail(
      quizScene([question({ options: [{ label: 'Venus', value: 'first-planet' }] })]),
    ).textContent!;

    expect(text).toContain('AVenus');
    expect(text).not.toContain('first-planet');
  });

  it('asks with a checkbox when several answers are allowed, a radio otherwise', () => {
    const badges = (type: string) =>
      [
        ...thumbnail(quizScene([question({ type })])).querySelectorAll(
          '[aria-hidden="true"] .grid-cols-2 > div > span:first-child',
        ),
      ].map((badge) =>
        badge.className.includes('rounded-[3px]')
          ? 'checkbox'
          : badge.className.includes('rounded-full')
            ? 'radio'
            : 'other',
      );

    expect(badges('single')).toEqual(['radio', 'radio', 'radio']);
    expect(badges('multiple')).toEqual(['checkbox', 'checkbox', 'checkbox']);
  });

  it('falls back to the mockup until a question has text', () => {
    for (const questions of [[], [question({ question: '' })]]) {
      const host = thumbnail(quizScene(questions));
      expect(host.textContent, JSON.stringify(questions)).toBe('');
    }
  });

  it('shows the mockup rather than failing on questions it cannot read', () => {
    // A thumbnail is on every card and rail: content the classroom cannot play
    // must not be what takes one of them down.
    for (const content of [{ type: 'quiz', questions: 'none' }, undefined]) {
      const unreadable = { ...quizScene([]), content } as unknown as Scene;

      expect(thumbnail(unreadable).textContent, String(content)).toBe('');
    }
  });

  it('reads an option a model wrote as plain text, and badges it by its position', () => {
    // Nothing normalizes quiz content on its way in or out, and the other
    // readers of it accept an option that is a string as well as an object.
    const text = thumbnail(
      quizScene([question({ options: ['Venus', 'Earth'] as unknown as object[] })]),
    ).textContent!;

    expect(text).toContain('AVenus');
    expect(text).toContain('BEarth');
  });

  it('is text-free when compact: the generic mockup', () => {
    const host = thumbnail(quizScene([question()]), { compact: true });

    expect(host.textContent).toBe('');
  });

  it('is a picture of the page: text to read, with nothing to answer with', () => {
    const host = thumbnail(quizScene([question()]));

    expect(host.querySelector('input, button, iframe, [contenteditable]')).toBeNull();
    expect(host.querySelector('[aria-hidden="true"]')!.textContent).toContain(
      QUIZ_QUESTION.question,
    );
  });
});

describe('math in a quiz thumbnail', () => {
  const text = 'Which is larger: $\\frac{1}{2}$ or $\\sqrt{2}$?';

  it('loads the typesetter only for text that may hold math', () => {
    for (const plain of [QUIZ_QUESTION.question, 'Pick the inner planet', 'Is Mars red?']) {
      expect(mayHoldMath(plain), plain).toBe(false);
    }
    // Whatever the typesetter typesets must load it. Each shape it typesets is
    // listed, so that a new one cannot slip through as plain text.
    const typeset = [
      text,
      'Solve \\(x^2 = 4\\)',
      '\\[a^2 + b^2 = c^2\\]',
      '\\alpha + \\beta = 1',
      '2x = 10',
      'Solve x^2+y^2=25 today',
    ];
    for (const maths of typeset) {
      const isTypeset = renderQuizMathText(maths).some((segment) => segment.type === 'math');
      expect(isTypeset, maths).toBe(true);
      expect(mayHoldMath(maths), maths).toBe(true);
    }
  });

  it('shows the text as written until the typesetter has loaded, then typeset', async () => {
    const cover = () => thumbnail(quizScene([{ ...QUIZ_QUESTION, question: text }]));

    expect(cover().querySelector('.katex')).toBeNull();
    await vi.dynamicImportSettled();

    const typeset = cover();
    expect(typeset.querySelectorAll('.katex').length).toBe(2);
    expect(typeset.textContent).toContain('Which is larger:');
  });

  it('counts a formula by what it typesets to, so a short one keeps its half row', () => {
    // `\frac{1}{2}` is eleven characters as written and typesets to a narrow
    // fraction: read as written, it would send two short options onto a row each.
    const gridOf = (label: string) =>
      thumbnail(
        quizScene([
          {
            ...QUIZ_QUESTION,
            options: [{ label, value: 'A' }, ...QUIZ_QUESTION.options.slice(1, 3)],
          },
        ]),
      ).querySelector('[aria-hidden="true"] .grid-cols-2');

    expect(gridOf('\\frac{1}{2}')).not.toBeNull();
    // So would the characters that only mark a formula off.
    expect(gridOf('\\(x^{2}+y^{2}\\)')).not.toBeNull();
  });

  it('typesets as the quiz page does, and leaves text without math as it is', () => {
    expect(render(createElement(QuizMathText, { text })).querySelectorAll('.katex').length).toBe(2);
    expect(render(createElement(QuizMathText, { text: QUIZ_QUESTION.question })).innerHTML).toBe(
      `<span>${QUIZ_QUESTION.question}</span>`,
    );
  });

  it('keeps the text as written when the typesetter fails to load', async () => {
    // A thumbnail is on every course card, so a chunk that does not load —
    // offline, or after a release replaced it — must not take the page down.
    // Rendered the way the browser does: the server renderer asks no boundary.
    vi.resetModules();
    vi.doMock('@/components/scene-renderers/quiz-math-text', () => {
      throw new Error('Chunk failed to load');
    });
    try {
      const { QuizSceneThumbnail } = await import('@/components/stage/scene-thumbnails/quiz');
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const host = document.createElement('div');
      const root = createRoot(host, { onCaughtError: () => {} });
      const scene = quizScene([{ ...QUIZ_QUESTION, question: text }]) as Extract<
        Scene,
        { type: 'quiz' }
      >;
      await act(async () => root.render(createElement(QuizSceneThumbnail, { scene })));
      await act(async () => {
        await vi.dynamicImportSettled();
      });

      expect(host.querySelectorAll('.katex')).toHaveLength(0);
      expect(host.textContent).toContain(text);
      await act(async () => root.unmount());
    } finally {
      vi.doUnmock('@/components/scene-renderers/quiz-math-text');
      vi.resetModules();
    }
  });
});

describe('the pbl slot', () => {
  it('shows the project a v2 scene names, with its description', () => {
    const text = thumbnail(
      pblScene({ projectV2: { title: 'Water quality survey', description: 'Survey the river.' } }),
    ).textContent!;

    expect(text).toContain('Water quality survey');
    expect(text).toContain('Survey the river.');
  });

  it('reads a pre-v2 project from its legacy config', () => {
    const text = thumbnail(
      pblScene({
        projectConfig: {
          projectInfo: { title: 'Bridge builder', description: 'Span the valley.' },
        },
      }),
    ).textContent!;

    expect(text).toContain('Bridge builder');
    expect(text).toContain('Span the valley.');
  });

  it("falls back to the scene's title for a v3 scene, which only references its project", () => {
    const text = thumbnail(
      pblScene({ projectV3: { id: 'greeting-python', version: '1.0.0' } }, 'Greeting in Python'),
    ).textContent!;

    expect(text).toBe('Greeting in Python');
  });

  it('shows no description when the project has none', () => {
    const text = thumbnail(
      pblScene({ projectV2: { title: 'Bridge builder', description: '' } }),
    ).textContent!;

    expect(text).toBe('Bridge builder');
  });

  it('falls back to the mockup until something names the project', () => {
    const host = thumbnail(pblScene({ projectV3: { id: 'greeting-python', version: '1' } }, '  '));

    expect(host.textContent).toBe('');
  });

  it('falls back to the scene’s title for a scene that carries no content', () => {
    const bare = { ...pblScene(), content: undefined } as unknown as Scene;

    expect(thumbnail(bare).textContent).toBe('The pbl scene');
  });

  it('is text-free when compact: the generic mockup', () => {
    const host = thumbnail(SCENE_FIXTURES.pbl, { compact: true });

    expect(host.textContent).toBe('');
  });

  it('is a picture of the project: plain text, and never the workspace', () => {
    const host = thumbnail(SCENE_FIXTURES.pbl);

    expect(host.querySelector('iframe, input, button')).toBeNull();
  });
});

describe('the interactive slot', () => {
  const live = (host: HTMLElement) => host.querySelector('[inert] .thumbnail-interactive');

  it('draws a page with HTML live, in an inert box', () => {
    const host = thumbnail(interactiveScene({ widgetType: 'simulation' }), { size: 240 });

    expect(live(host)).not.toBeNull();
    expect(host.textContent).not.toContain('The interactive scene');
  });

  it('draws a page with only a URL live too: the classroom plays either', () => {
    const host = thumbnail(
      interactiveScene({ html: undefined, url: 'https://example.test/page.html' }),
    );

    expect(live(host)).not.toBeNull();
  });

  it('stands in a still of the page while the tile is off screen', () => {
    const host = thumbnail(interactiveScene({ widgetType: 'simulation' }), { visible: false });

    expect(host.querySelector('[inert], .thumbnail-interactive')).toBeNull();
    expect(host.textContent).toContain('The interactive scene');
    expect(host.querySelector('svg.lucide-flask-conical')).not.toBeNull();
  });

  it('stands in a still when asked for one that runs nothing', () => {
    const host = thumbnail(interactiveScene(), { live: false });

    expect(host.querySelector('[inert], .thumbnail-interactive')).toBeNull();
    expect(host.textContent).toContain('The interactive scene');
  });

  it('stands in a still for a page with neither HTML nor a URL', () => {
    const host = thumbnail(interactiveScene({ html: undefined }));

    expect(host.querySelector('[inert], .thumbnail-interactive')).toBeNull();
    expect(host.textContent).toContain('The interactive scene');
  });

  it('stands in a still for a scene that carries no content', () => {
    const bare = { ...interactiveScene(), content: undefined } as unknown as Scene;
    const host = thumbnail(bare);

    expect(host.querySelector('[inert], .thumbnail-interactive')).toBeNull();
    expect(host.textContent).toContain('The interactive scene');
  });

  it('drops the title from the still when compact', () => {
    const host = thumbnail(interactiveScene(), { visible: false, compact: true });

    expect(host.textContent).not.toContain('The interactive scene');
    expect(host.querySelector('svg.lucide-atom')).not.toBeNull();
  });
});

import { describe, expect, it } from 'vitest';

import { coverScene, interactiveCoverOf } from '@/lib/utils/course-cover';
import type { Scene } from '@/lib/types/stage';

/** A scene as the cover selection sees it: its type, and where it sits in the list. */
function scene(id: string, type: Scene['type'], order = 0): Scene {
  return { id, stageId: 'course', type, title: id, order } as Scene;
}

/** A scene record reduced to the fields the static cover reads. */
function interactiveScene(fields: {
  title?: string | null;
  content?: object | null;
  widgetType?: string | null;
  widgetConfigType?: string | null;
}): Parameters<typeof interactiveCoverOf>[0] {
  return {
    title: fields.title ?? null,
    content:
      fields.content === undefined
        ? {
            type: 'interactive',
            ...(fields.widgetType ? { widgetType: fields.widgetType } : {}),
            ...(fields.widgetConfigType ? { widgetConfig: { type: fields.widgetConfigType } } : {}),
          }
        : fields.content,
  } as Parameters<typeof interactiveCoverOf>[0];
}

describe('coverScene', () => {
  it("is the course's first scene, whatever its type", () => {
    for (const type of ['slide', 'quiz', 'interactive', 'pbl'] as const) {
      expect(coverScene([scene('opening', type), scene('later', 'slide')])?.id).toBe('opening');
    }
  });

  it('stays the first scene when a slide comes later', () => {
    // The rule this one replaces looked for the first slide anywhere in the
    // course, and gave a course that opens on another scene that later slide.
    const cover = coverScene([scene('opening-quiz', 'quiz'), scene('later-slide', 'slide')]);

    expect(cover?.id).toBe('opening-quiz');
  });

  it('follows the list — the order the classroom plays in — whatever the order fields say', () => {
    const cover = coverScene([
      scene('listed-first', 'interactive', 9),
      scene('listed-second', 'slide', 1),
    ]);

    expect(cover?.id).toBe('listed-first');
  });

  it('is null for a course without a scene', () => {
    expect(coverScene([])).toBeNull();
  });
});

describe('interactiveCoverOf', () => {
  it('trims the title and keeps an empty one', () => {
    expect(interactiveCoverOf(interactiveScene({ title: '  Phase changes  ' }))).toEqual({
      title: 'Phase changes',
      widgetType: null,
    });
    expect(interactiveCoverOf(interactiveScene({ title: null }))).toEqual({
      title: '',
      widgetType: null,
    });
  });

  it("falls back to the widget config's kind when widgetType is absent", () => {
    // The DSL permits a scene that names its kind only through widgetConfig.
    expect(
      interactiveCoverOf(interactiveScene({ title: 'Water cycle', widgetConfigType: 'diagram' })),
    ).toEqual({ title: 'Water cycle', widgetType: 'diagram' });
    // An explicit widgetType wins.
    expect(
      interactiveCoverOf(
        interactiveScene({
          title: 'Both set',
          widgetType: 'game',
          widgetConfigType: 'diagram',
        }),
      ),
    ).toEqual({ title: 'Both set', widgetType: 'game' });
  });

  it('reads a scene record without content', () => {
    expect(
      interactiveCoverOf(interactiveScene({ title: 'Orbit simulator', content: null })),
    ).toEqual({ title: 'Orbit simulator', widgetType: null });
  });
});

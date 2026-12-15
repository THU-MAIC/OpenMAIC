import type { Scene } from '@/lib/types/stage';

/** A scene of `type` carrying `content`: what the thumbnail slots picture. */
function scene(type: Scene['type'], content: object, title = `The ${type} scene`): Scene {
  return {
    id: `scene-${type}`,
    stageId: 'course',
    type,
    title,
    order: 0,
    content,
  } as unknown as Scene;
}

export const slideScene = (): Scene =>
  scene('slide', {
    type: 'slide',
    canvas: { id: 'canvas-1', viewportSize: 1000, viewportRatio: 0.5625, elements: [] },
  });

export const quizScene = (questions: object[]): Scene => scene('quiz', { type: 'quiz', questions });

/** An interactive page; `content` replaces the default HTML page's fields. */
export const interactiveScene = (content: object = {}): Scene =>
  scene('interactive', { type: 'interactive', html: '<!doctype html><p>Orbit</p>', ...content });

/** A project-based scene; `title` is the scene's own, which a v3 scene names its project by. */
export const pblScene = (content: object = {}, title?: string): Scene =>
  scene('pbl', { type: 'pbl', ...content }, title);

/** A first question with three options to pick from. */
export const QUIZ_QUESTION = {
  id: 'q1',
  type: 'single',
  question: 'Which planet has the thickest atmosphere?',
  options: [
    { label: 'Venus', value: 'A' },
    { label: 'Earth', value: 'B' },
    { label: 'Mars', value: 'C' },
  ],
};

/** One scene of each type the contract lists, each with something to show. */
export const SCENE_FIXTURES: Record<Scene['type'], Scene> = {
  slide: slideScene(),
  quiz: quizScene([QUIZ_QUESTION]),
  interactive: interactiveScene({ widgetType: 'simulation' }),
  pbl: pblScene({ projectV2: { title: 'Water quality survey', description: 'Survey the river.' } }),
};

// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  learnerKey: 'learner-1',
  language: 'en-US',
  saved: [] as { stage: { id: string } }[],
  existing: new Set<string>(),
  saveError: null as Error | null,
}));

vi.mock('@/lib/i18n/config', () => ({
  default: {
    get language() {
      return mocks.language;
    },
  },
}));

vi.mock('@/lib/persistence/bootstrap', () => ({
  getPersistenceLearnerKey: async () => mocks.learnerKey,
}));
vi.mock('@/lib/course-saving/stored-course', () => ({
  storedCourses: {
    add: async (document: { stage: { id: string } }) => {
      if (mocks.saveError) throw mocks.saveError;
      if (mocks.existing.has(document.stage.id)) throw refusal(409, 'COURSE_EXISTS');
      mocks.saved.push(document);
      mocks.existing.add(document.stage.id);
    },
  },
}));

import {
  findGuideCourse,
  guideCourseIdFor,
  guideCourseLocale,
  isGuideCourseId,
  seedGuideCourse,
  toGuideCourseDocument,
} from '@/lib/workbench/guide-course';
import {
  currentGuideCourseIdPattern,
  guideCourseGenerationOf,
  GUIDE_SEED_GENERATION,
} from '@/lib/persistence/guide-course-id';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';
import { resolveCourseChatBootstrap } from '@/lib/workbench/course-chat-bootstrap';

const refusal = (status: number, code: string) => new RuntimeApiError(status, code, code);

const doc = {
  stage: { id: 'guide-openmaic-zh', name: '5 分钟学会用 OpenMAIC' },
  scenes: [{ id: 'scene-p1', stageId: 'guide-openmaic-zh', type: 'slide' }],
};

beforeEach(() => {
  localStorage.clear();
  mocks.saved = [];
  mocks.existing.clear();
  mocks.saveError = null;
  mocks.learnerKey = 'learner-1';
  mocks.language = 'en-US';
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(doc)),
  );
});

describe('the seeded guide course', () => {
  it('re-keys the shipped document onto the owner’s id, scene ids included', () => {
    const document = toGuideCourseDocument(doc, 'stage-guide-x', 1);
    expect(document?.stage.id).toBe('stage-guide-x');
    expect(document?.scenes[0].id).toBe('stage-guide-x-scene-p1');
    expect(document?.scenes[0].stageId).toBe('stage-guide-x');
    expect(toGuideCourseDocument({ stage: {} }, 'x', 1)).toBeNull();
  });

  it('names the seed generation in its ids, the first one without a segment', () => {
    const current = guideCourseIdFor('a');
    expect(current).toMatch(/^stage-guide-[0-9a-f]{16}$/);
    expect(guideCourseGenerationOf(current)).toBe(GUIDE_SEED_GENERATION);
    const other = guideCourseIdFor('a', 'g2');
    expect(other).toMatch(/^stage-guide-g2-[0-9a-f]{16}$/);
    expect(guideCourseGenerationOf(other)).toBe('g2');
    // Only the current generation is the guide course; anything else is ordinary.
    expect(isGuideCourseId(other)).toBe(false);
    expect(isGuideCourseId('stage-guide-x')).toBe(false);
    expect(guideCourseGenerationOf('stage-other')).toBeNull();
    const pattern = new RegExp(currentGuideCourseIdPattern());
    expect(pattern.test(current)).toBe(true);
    expect(pattern.test(other)).toBe(false);
  });

  it('has one stable id per owner, and different owners different ids', () => {
    expect(guideCourseIdFor('a')).toBe(guideCourseIdFor('a'));
    expect(guideCourseIdFor('a')).not.toBe(guideCourseIdFor('b'));
    expect(isGuideCourseId(guideCourseIdFor('a'))).toBe(true);
  });

  it('selects Chinese and Italian guide documents and falls back to English', () => {
    expect(guideCourseLocale('zh-TW')).toBe('zh');
    expect(guideCourseLocale('zh-CN')).toBe('zh');
    expect(guideCourseLocale('it-IT')).toBe('it');
    expect(guideCourseLocale('it-CH')).toBe('it');
    expect(guideCourseLocale('IT')).toBe('it');
    expect(guideCourseLocale('en-US')).toBe('en');
    expect(guideCourseLocale('fr-FR')).toBe('en');
    expect(guideCourseLocale('ja-JP')).toBe('en');
    expect(guideCourseLocale(undefined)).toBe('en');
  });

  it('requests the Italian document for an Italian interface', async () => {
    mocks.language = 'it-IT';
    const { default: italian } = await import('../../public/guide-course/it.json');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(italian)),
    );
    expect(await seedGuideCourse(undefined, [])).toBe('created');
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith('/guide-course/it.json', { cache: 'no-cache' });
    expect(mocks.saved[0]?.stage).toMatchObject({ name: 'OpenMAIC in 5 minuti' });
  });

  it('uses the English guide when a deployment has no Italian document', async () => {
    mocks.language = 'it-IT';
    const { default: english } = await import('../../public/guide-course/en.json');
    const fetchMock = vi.fn(async (url: string) =>
      url.endsWith('/it.json') ? new Response(null, { status: 404 }) : Response.json(english),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(await seedGuideCourse({ src: '/custom/{locale}.json' }, [])).toBe('created');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/custom/it.json',
      '/custom/en.json',
    ]);
    expect(mocks.saved[0]?.stage).toMatchObject({ name: english.stage.name });
  });

  it('is written once, and a second load (or tab) writes nothing', async () => {
    expect(await seedGuideCourse(undefined, [])).toBe('created');
    expect(await seedGuideCourse(undefined, [])).toBe('settled');
    expect(mocks.saved).toHaveLength(1);
  });

  it('is left alone when the owner already has it (another device seeded it)', async () => {
    const id = guideCourseIdFor('learner-1');
    mocks.existing.add(id);
    expect(await seedGuideCourse(undefined, [])).toBe('settled');
    expect(mocks.saved).toHaveLength(0);
  });

  it('is not seeded beside another guide course already in the library (a claimed copy)', async () => {
    const claimed = guideCourseIdFor('anonymous-before-sign-in');
    expect(claimed).not.toBe(guideCourseIdFor('learner-1'));
    expect(await seedGuideCourse(undefined, [{ id: 'stage-other' }, { id: claimed }])).toBe(
      'settled',
    );
    expect(mocks.saved).toHaveLength(0);
  });

  it('is seeded beside a copy of an older generation, which stays an ordinary course', async () => {
    const older = guideCourseIdFor('learner-1', 'g0');
    expect(await seedGuideCourse(undefined, [{ id: older }])).toBe('created');
    expect(mocks.saved.map((saved) => saved.stage.id)).toEqual([guideCourseIdFor('learner-1')]);
    expect(findGuideCourse([{ id: older }, { id: guideCourseIdFor('learner-1') }])).toBe(
      guideCourseIdFor('learner-1'),
    );
    expect(findGuideCourse([{ id: older }])).toBeNull();
  });

  it('does not take another owner’s copy for this owner’s', async () => {
    const theirs = { id: guideCourseIdFor('learner-2'), isOwner: false };
    expect(findGuideCourse([theirs])).toBeNull();
    expect(await seedGuideCourse(undefined, [theirs])).toBe('created');
  });

  it('asks for a reload when the server holds a guide course the list missed (a claim landed)', async () => {
    mocks.saveError = refusal(403, 'GUIDE_COURSE_EXISTS');
    expect(await seedGuideCourse(undefined, [])).toBe('present');
    mocks.saveError = null;
    // Settled: a later load writes nothing.
    expect(await seedGuideCourse(undefined, [])).toBe('settled');
    expect(mocks.saved).toHaveLength(0);
  });

  it('is not seeded again once deleted: the retired id is refused for good', async () => {
    mocks.saveError = refusal(409, 'COURSE_DELETED');
    expect(await seedGuideCourse(undefined, [])).toBe('settled');
    mocks.saveError = null;
    expect(await seedGuideCourse(undefined, [])).toBe('settled');
    expect(mocks.saved).toHaveLength(0);
  });

  it('tries again on a later load after a transient failure', async () => {
    mocks.saveError = refusal(503, 'UNAVAILABLE');
    expect(await seedGuideCourse(undefined, [])).toBe('retry');
    mocks.saveError = null;
    expect(await seedGuideCourse(undefined, [])).toBe('created');
  });

  it('is off when the deployment turns it off', async () => {
    expect(await seedGuideCourse(false, [])).toBe('off');
    expect(mocks.saved).toHaveLength(0);
  });

  it('opened on its own, is shown alone like any browsed course', () => {
    // No conversation is carried beside it; the tour asks for an empty one.
    const id = guideCourseIdFor('learner-1');
    expect(resolveCourseChatBootstrap({ courseId: id, sessionId: null })).toEqual({
      kind: 'browse',
      courseId: id,
    });
    expect(
      resolveCourseChatBootstrap({ courseId: id, sessionId: null, newConversationRequested: true }),
    ).toEqual({ kind: 'draft', courseId: id });
  });
});

it('does not grant sizing rights to a guide template', () => {
  const element = { id: 't', height: 182, type: 'text', content: 'draft' };
  const template = {
    stage: { id: 'old' },
    scenes: [
      {
        id: 'a',
        content: {
          type: 'slide',
          canvas: { elements: [{ ...element, autoHeight: true, textOverflow: {} }] },
        },
      },
    ],
  };
  const scene = toGuideCourseDocument(template, 'copy', 123)?.scenes[0];
  if (scene?.content.type !== 'slide') throw Error();
  expect(scene.content.canvas.elements).toEqual([element]);
  expect(template.scenes[0].content.canvas.elements[0]).toHaveProperty('autoHeight');
});

describe('Italian guide document', () => {
  it('keeps the original scene structure, translated speech and quiz keys', async () => {
    const { default: english } = await import('../../public/guide-course/en.json');
    const { default: italian } = await import('../../public/guide-course/it.json');
    const { validateAppScene, validateAppStage } = await import('@/lib/document-store/validators');
    expect(italian.stage.name).toBe('OpenMAIC in 5 minuti');
    expect(italian.scenes.map(({ type }) => type)).toEqual(english.scenes.map(({ type }) => type));
    expect(validateAppStage(italian.stage)).toMatchObject({ valid: true });
    for (const scene of italian.scenes) {
      expect(validateAppScene(scene), scene.title).toMatchObject({ valid: true });
    }
    const originalSpeech = english.scenes.flatMap(({ actions }) =>
      actions.filter(({ type }) => type === 'speech'),
    );
    const localizedSpeech = italian.scenes.flatMap(({ actions }) =>
      actions.filter(({ type }) => type === 'speech'),
    );
    expect(localizedSpeech).toHaveLength(19);
    expect(localizedSpeech.map(({ id }) => id)).toEqual(originalSpeech.map(({ id }) => id));
    for (const action of localizedSpeech) {
      expect(action).not.toHaveProperty('audioUrl');
      expect(action).not.toHaveProperty('audioId');
    }
    const quiz = italian.scenes.find(({ type }) => type === 'quiz');
    const originalQuiz = english.scenes.find(({ type }) => type === 'quiz');
    expect(quiz?.content.questions?.map(({ answer }) => answer)).toEqual(
      originalQuiz?.content.questions?.map(({ answer }) => answer),
    );
  });

  it('runs all seven translated interactive controls', async () => {
    const { default: italian } = await import('../../public/guide-course/it.json');
    const scene = italian.scenes.find(({ type }) => type === 'interactive');
    expect(scene?.content.html).toBeTruthy();
    const page = new DOMParser().parseFromString(scene!.content.html!, 'text/html');
    const script = page.querySelector('script')?.textContent;
    expect(script).toBeTruthy();
    // Execute only the checked-in guide's script in an isolated test document.
    new Function('document', 'window', script!)(page, { addEventListener: vi.fn() });
    const buttons = Array.from(page.querySelectorAll<HTMLButtonElement>('.btn'));
    expect(buttons).toHaveLength(7);
    for (const button of buttons) button.click();
    expect(page.getElementById('count')?.textContent).toBe('Provati 7 / 7');
    expect(page.getElementById('tt')?.textContent).toBe('Li hai provati tutti!');
  });
});

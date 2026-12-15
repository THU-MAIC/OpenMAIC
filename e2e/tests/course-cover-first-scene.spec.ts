import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures/base';
import { seedServerDocument, uniqueStageId } from '../fixtures/server-seed';
import { defaultTheme } from '../fixtures/test-data/slide-theme';
import { SETTINGS_KV_KEY, createSettingsStorage } from '../fixtures/test-data/settings';

/**
 * A course's cover is its first scene, whatever its type. The rule this
 * replaced looked for the first slide anywhere in the course, so a course that
 * opened on a quiz, an interactive page or a project showed a later slide.
 *
 * Every course here opens on one scene type and goes on with a slide.
 */

type Opening = 'slide' | 'quiz' | 'interactive' | 'pbl';

const OPENINGS: readonly Opening[] = ['slide', 'quiz', 'interactive', 'pbl'];

const QUESTION = 'Which planet has the thickest atmosphere?';
/** A question carrying two formulas. */
const MATHS_QUESTION = 'Which is larger: $\\frac{1}{2}$ or $\\sqrt{2}$?';
const PROJECT_TITLE = 'Water quality survey';

const PAGE_HTML = `<!doctype html><html><body style="margin:0;display:grid;place-items:center;height:100vh;background:#ecfdf5">
  <p style="font:600 24px sans-serif;color:#065f46">Orbit simulator</p>
</body></html>`;

/** A project as the planner seeds one: what a pbl scene carries before its first milestone is done. */
const PROJECT = {
  uiPhase: 'hero',
  title: PROJECT_TITLE,
  description: 'Survey the river.',
  proficiency: 'intermediate',
  language: 'en-US',
  tags: [],
  status: 'designing',
  roles: [{ id: 'instructor', type: 'instructor', name: 'Tutor' }],
  milestones: [],
  submissions: [],
  evaluations: [],
  engagementEvents: [],
  threads: [{ agentId: 'instructor', messages: [] }],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function slideCanvas(id: string) {
  return {
    id,
    viewportSize: 1000,
    viewportRatio: 0.5625,
    theme: defaultTheme,
    background: { type: 'solid', color: '#1e3a8a' },
    elements: [],
  };
}

/** The course's opening scene: one of each type the contract lists. */
function openingScene(stageId: string, type: Opening, order = 0, question = QUESTION) {
  const scene = {
    id: `${stageId}-${type}`,
    stageId,
    type,
    title: `The ${type} page`,
    order,
  };
  const content =
    type === 'quiz'
      ? {
          type,
          questions: [
            {
              id: 'q1',
              type: 'single',
              question,
              options: [
                { value: 'A', label: 'Venus' },
                { value: 'B', label: 'Earth' },
              ],
            },
          ],
        }
      : type === 'interactive'
        ? { type, html: PAGE_HTML }
        : type === 'pbl'
          ? { type, projectV2: PROJECT }
          : { type, canvas: slideCanvas(`${stageId}-${type}-canvas`) };
  return { ...scene, content };
}

function laterSlide(stageId: string, order: number) {
  return {
    id: `${stageId}-later-slide`,
    stageId,
    type: 'slide',
    title: 'A slide that comes later',
    order,
    content: { type: 'slide', canvas: slideCanvas(`${stageId}-later-canvas`) },
  };
}

/** Store a course named `name` whose scenes `build` lays out for its id. */
async function seedCourse(
  page: Page,
  name: string,
  build: (stageId: string) => Record<string, unknown>[],
) {
  const stageId = uniqueStageId('course-cover');
  const now = Date.now();
  await seedServerDocument(page, {
    stage: { id: stageId, name, description: '', createdAt: now, updatedAt: now },
    scenes: build(stageId),
    outline: { outlines: [], generationComplete: true, createdAt: now, updatedAt: now },
  });
  return stageId;
}

test('the home library gives a course its first scene for a cover, whatever the type', async ({
  page,
}) => {
  const prefix = `Cover ${crypto.randomUUID().slice(0, 6)}`;
  await page.goto('/', { waitUntil: 'networkidle' });
  for (const type of OPENINGS) {
    await seedCourse(page, `${prefix} ${type}`, (stageId) => [
      openingScene(stageId, type),
      laterSlide(stageId, 1),
    ]);
  }

  await page.goto('/');
  const card = (type: Opening) =>
    page.locator('.group.cursor-pointer').filter({ hasText: `${prefix} ${type}` });
  const cover = (type: Opening) => card(type).getByTestId('course-cover');

  for (const type of OPENINGS) {
    await cover(type).scrollIntoViewIfNeeded();
    // The opening scene, not the slide that comes after it.
    await expect(cover(type)).toHaveAttribute('data-cover-type', type);
  }

  // Each cover is a picture of its own opening scene.
  await expect(cover('quiz')).toContainText(QUESTION);
  await expect(cover('pbl')).toContainText(PROJECT_TITLE);
  // An interactive page is drawn live, in the scaled thumbnail iframe.
  await expect(cover('interactive').locator('iframe[title="Interactive Preview"]')).toBeVisible();
});

test('the sidebars picture a scene of every type through the same slot', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('locale', 'en-US'));
  // Both rails start collapsed; open them.
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key!, value!),
    [SETTINGS_KV_KEY, createSettingsStorage({ agentMode: 'auto', sidebarCollapsed: false })],
  );
  const stageId = await seedCourse(page, 'Course cover sidebars', (id) =>
    OPENINGS.map((type, order) => openingScene(id, type, order)),
  );

  await page.goto(`/classroom/${stageId}`);

  // Playback's scene sidebar: one tile per scene, each drawn by its type's slot.
  const playback = page.getByTestId('scene-list').getByTestId('scene-thumbnail');
  await expect(playback).toHaveCount(OPENINGS.length);
  for (const [index, type] of OPENINGS.entries()) {
    await expect(playback.nth(index)).toHaveAttribute('data-scene-type', type);
  }

  // The editor's page rail, once the course is in edit mode. The edit control
  // depends on the build: a Learn | Edit pair where the workbench is part of
  // it, a switch otherwise. Wait for whichever this build renders before
  // asking which: asked earlier, the answer is "neither".
  const workbenchEdit = page
    .getByTestId('classroom-workbench-controls')
    .getByRole('button', { name: 'Edit', exact: true });
  const editSwitch = page.getByRole('switch', { name: /edit course/i }).first();
  await expect(workbenchEdit.or(editSwitch).first()).toBeVisible();
  await page
    .getByRole('button', { name: /got it/i })
    .click({ timeout: 3000 })
    .catch(() => {});
  if (await workbenchEdit.count()) {
    await workbenchEdit.click();
  } else if ((await editSwitch.getAttribute('aria-checked')) !== 'true') {
    await editSwitch.click();
  }
  const editor = page.getByTestId('slide-nav-rail').getByTestId('scene-thumbnail');
  await expect(editor).toHaveCount(OPENINGS.length);
  for (const [index, type] of OPENINGS.entries()) {
    await expect(editor.nth(index)).toHaveAttribute('data-scene-type', type);
  }

  // What a tile shows is its scene, as a slide's tile shows the slide: the quiz
  // its first question, the project its title.
  for (const rail of ['scene-list', 'slide-nav-rail']) {
    const tile = (type: Opening) =>
      page.getByTestId(rail).locator(`[data-testid="scene-thumbnail"][data-scene-type="${type}"]`);
    await expect(tile('quiz').getByText(QUESTION)).toBeVisible();
    await expect(tile('pbl').getByText(PROJECT_TITLE)).toBeVisible();
  }
});

test('a question with math in it is typeset in its cover, as the quiz page typesets it', async ({
  page,
}) => {
  const prefix = `Cover ${crypto.randomUUID().slice(0, 6)}`;
  await page.goto('/', { waitUntil: 'networkidle' });
  await seedCourse(page, `${prefix} maths`, (stageId) => [
    openingScene(stageId, 'quiz', 0, MATHS_QUESTION),
    laterSlide(stageId, 1),
  ]);

  await page.goto('/');
  const cover = page
    .locator('.group.cursor-pointer')
    .filter({ hasText: `${prefix} maths` })
    .getByTestId('course-cover');
  await cover.scrollIntoViewIfNeeded();
  // Both formulas of the question, not their source. The typesetter is loaded
  // for a cover like this one; the library does not otherwise load it.
  await expect(cover.locator('.katex')).toHaveCount(2);
});

test('a phone’s course row is too narrow to read a question in, so it shows the quiz mockup', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const prefix = `Cover ${crypto.randomUUID().slice(0, 6)}`;
  await page.goto('/', { waitUntil: 'load' });
  await seedCourse(page, `${prefix} quiz`, (stageId) => [
    openingScene(stageId, 'quiz'),
    laterSlide(stageId, 1),
  ]);

  await page.goto('/', { waitUntil: 'load' });
  await page.getByTestId('home-history-open').click();
  const cover = page
    .locator('.home-course-card')
    .filter({ hasText: `${prefix} quiz` })
    .getByTestId('course-cover');
  await expect(cover).toHaveAttribute('data-cover-type', 'quiz');
  // The question is the cover; a tile this narrow cannot be read in, so its
  // mockup stands in rather than a few clipped words.
  await expect(cover.getByText(QUESTION)).toBeHidden();
});

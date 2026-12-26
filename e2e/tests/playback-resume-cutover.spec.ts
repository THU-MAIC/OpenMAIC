import { test, expect } from '../fixtures/base';
import { createSettingsStorage } from '../fixtures/test-data/settings';
import type { Page } from '@playwright/test';
import { seedServerDocument, setCurrentScene, uniqueStageId } from '../fixtures/server-seed';

/**
 * Where the learner is in a course: the Runtime has it while the lecture plays,
 * the device keeps nothing once it does, and another browser of the same
 * learner opens the course there. Consumed-discussion state is volatile by
 * decision — a re-shown proactive card auto-skips.
 */

const STAGE_PREFIX = 'stage-playback-e2e';
const SCENE_ID = 'scene-playback-e2e';
const SECOND_SCENE_ID = 'scene-playback-e2e-2';

async function seedStage(page: Page): Promise<string> {
  await page.goto('/classroom/warmup-nonexistent');
  const stageId = uniqueStageId(STAGE_PREFIX);
  const now = Date.now();
  await seedServerDocument(page, {
    stage: { id: stageId, name: 'Playback E2E Stage', createdAt: now, updatedAt: now },
    scenes: [
      {
        id: SCENE_ID,
        stageId,
        type: 'slide',
        title: 'Playback E2E Scene',
        order: 0,
        content: { type: 'slide', canvas: { elements: [], background: { color: '#ffffff' } } },
        actions: [
          { id: 'act-speech-1', type: 'speech', text: 'One.' },
          { id: 'act-speech-2', type: 'speech', text: 'Two.' },
          { id: 'act-speech-3', type: 'speech', text: 'Three.' },
        ],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: SECOND_SCENE_ID,
        stageId,
        type: 'slide',
        title: 'Second page',
        order: 1,
        content: { type: 'slide', canvas: { elements: [], background: { color: '#ffffff' } } },
        actions: [{ id: 'act-speech-4', type: 'speech', text: 'Four.' }],
        createdAt: now,
        updatedAt: now,
      },
    ],
  });
  await setCurrentScene(page, stageId, SCENE_ID);
  return stageId;
}

async function readPosition(page: Page, stageId: string) {
  const response = await page.request.get(`/api/v1/courses/${stageId}/progress`);
  expect(response.status()).toBe(200);
  const { position } = (await response.json()) as {
    position: { sceneId: string; actionIndex: number } | null;
  };
  return position;
}

const keptOnDevice = (page: Page, stageId: string) =>
  page.evaluate(
    (stageId) => Object.keys(localStorage).filter((key) => key.endsWith(`:${stageId}`)),
    stageId,
  );

test('a course goes on where the learner left it, in another browser too', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  await page.addInitScript(
    (settings) => {
      localStorage.setItem('maic:account:settings-storage', settings);
    },
    createSettingsStorage({ autoPlayLecture: true }),
  );
  const stageId = await seedStage(page);

  await page.goto(`/classroom/${stageId}`);
  await expect(page.getByTestId('scene-title').first()).toBeAttached({ timeout: 30_000 });

  // The central play affordance is a non-semantic motion.div overlay
  // (canvas-area.tsx z-[102]); click it to start the lecture.
  const overlayPlay = page.locator('div[class*="z-[102]"] div.pointer-events-auto').first();
  await overlayPlay.waitFor({ state: 'visible', timeout: 15_000 });
  await overlayPlay.click();

  // Speech actions advance on reading-time timers; while they do, the position
  // is sent every ten seconds.
  await expect
    .poll(() => readPosition(page, stageId), { timeout: 60_000 })
    .toMatchObject({ sceneId: SECOND_SCENE_ID });
  // Closing the page sends what is left.
  await page.goto('about:blank');
  await page.goto('/classroom/warmup-nonexistent');
  await expect.poll(() => keptOnDevice(page, stageId)).toEqual([]);

  const device = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    storageState: { cookies: await page.context().cookies(), origins: [] },
  });
  const other = await device.newPage();
  await other.goto(`/classroom/${stageId}`);
  await expect(other.locator('[data-testid="scene-item"][data-active="true"]')).toContainText(
    'Second page',
    { timeout: 30_000 },
  );
  await device.close();
});

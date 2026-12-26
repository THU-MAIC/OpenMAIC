import type { BrowserContext, Page } from '@playwright/test';

import { readServerDocument, seedServerDocument, uniqueStageId } from '../fixtures/server-seed';
import { MockApi } from '../fixtures/mock-api';
import { expect, test } from '../fixtures/base';
import { createSettingsStorage } from '../fixtures/test-data/settings';
import { defaultTheme } from '../fixtures/test-data/slide-theme';

/**
 * Two tabs of one browser editing one course. Changes of different pages both
 * stay; of two changes of one page's canvas the last one saved stands, and
 * nobody is asked.
 */
const SETTINGS_STORAGE = createSettingsStorage({ sidebarCollapsed: false });
const EDIT = /\/api\/v1\/courses\/[^/]+\/edit$/;

function slide(stageId: string, order: number, now: number) {
  return {
    id: `scene-${order}`,
    stageId,
    type: 'slide',
    title: `Page ${order}`,
    order,
    content: {
      type: 'slide',
      canvas: {
        id: `slide-${order}`,
        viewportSize: 1000,
        viewportRatio: 0.5625,
        background: { type: 'solid', color: '#ffffff' },
        theme: defaultTheme,
        elements: [
          {
            id: `box-${order}`,
            type: 'shape',
            left: 100,
            top: 100,
            width: 200,
            height: 120,
            rotate: 0,
            viewBox: [200, 200],
            path: 'M 0 0 L 200 0 L 200 200 L 0 200 Z',
            fixedRatio: false,
            fill: order === 1 ? '#3b82f6' : '#10b981',
          },
        ],
      },
    },
    createdAt: now,
    updatedAt: now,
  };
}

async function seedCourse(page: Page): Promise<string> {
  const stageId = uniqueStageId('e2e-course-saving');
  const now = Date.now();
  await seedServerDocument(page, {
    stage: { id: stageId, name: 'Two tabs', createdAt: now, updatedAt: now },
    scenes: [slide(stageId, 1, now), slide(stageId, 2, now)],
    outline: { outlines: [], generationComplete: true, createdAt: now, updatedAt: now },
  });
  return stageId;
}

async function prepare(context: BrowserContext, locale: string) {
  await context.addInitScript(
    ([settings, language]) => {
      localStorage.setItem('maic:account:settings-storage', settings!);
      localStorage.setItem('locale', language!);
    },
    [SETTINGS_STORAGE, locale],
  );
}

async function openEditor(page: Page, stageId: string) {
  await page.goto(`/classroom/${stageId}`);
  await page.getByRole('switch').first().click();
  await expect(page.locator('[data-select-element-id="box-1"]')).toBeVisible({ timeout: 20_000 });
}

/** Drag the shape of the open page sideways. */
async function move(page: Page, order: number, by: number) {
  // A tab in the background draws nothing, and the drag would wait for it.
  await page.bringToFront();
  const shape = page.locator(`[data-select-element-id="box-${order}"]`);
  const box = await shape.boundingBox();
  if (!box) throw new Error('The shape is not on screen');
  const [x, y] = [box.x + box.width / 4, box.y + 1];
  await page.mouse.click(x, y);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + by, y, { steps: 10 });
  await page.mouse.up();
  // On screen, so the editor has committed it to the course.
  await expect.poll(async () => (await shape.boundingBox())!.x - box.x).toBeCloseTo(by, 0);
}

async function storedLeft(page: Page, stageId: string, order: number): Promise<number> {
  const document = await readServerDocument(page, stageId);
  const scene = document!.scenes.find(({ id }) => id === `scene-${order}`) as unknown as {
    content: { canvas: { elements: { left: number }[] } };
  };
  return scene.content.canvas.elements[0]!.left;
}

/** Hold the saves of a tab until the answer is called. */
async function holdSaves(page: Page): Promise<() => Promise<void>> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(EDIT, async (route) => {
    await released;
    await route.continue();
  });
  return async () => release();
}

/** A save goes out half a second after the last change; a busy machine takes longer. */
const SAVED = { timeout: 15_000 };

test.describe('Two tabs editing one course', () => {
  // Two editors open in every test.
  test.setTimeout(90_000);
  async function twoTabs(page: Page, context: BrowserContext, locale: string) {
    await prepare(context, locale);
    const stageId = await seedCourse(page);
    const other = await context.newPage();
    await new MockApi(other).mockModelSettings();
    await openEditor(page, stageId);
    await openEditor(other, stageId);
    return { stageId, other };
  }

  test('keep the changes of different pages', async ({ page, context }) => {
    const { stageId, other } = await twoTabs(page, context, 'en-US');
    const release = await holdSaves(other);
    await other.bringToFront();
    await other.getByTestId('slide-nav-rail').getByText('Page 2').first().click();
    await expect(other.locator('[data-select-element-id="box-2"]')).toBeVisible();
    await move(other, 2, 80);
    await move(page, 1, 80);
    await expect.poll(() => storedLeft(page, stageId, 1), SAVED).toBeGreaterThan(100);
    await release();
    await expect.poll(() => storedLeft(page, stageId, 2), SAVED).toBeGreaterThan(100);
    expect(await storedLeft(page, stageId, 1)).toBeGreaterThan(100);
  });

  test('keep the last save of a page changed in both, without a question', async ({
    page,
    context,
  }) => {
    const { stageId, other } = await twoTabs(page, context, 'en-US');
    const release = await holdSaves(other);
    const sent = other.waitForRequest(EDIT);
    await move(other, 1, 160);
    await sent;
    await move(page, 1, 60);
    await expect.poll(() => storedLeft(page, stageId, 1), SAVED).toBeGreaterThan(100);
    const first = await storedLeft(page, stageId, 1);

    await other.bringToFront();
    await release();
    await expect.poll(() => storedLeft(page, stageId, 1), SAVED).toBeGreaterThan(first);
    // The first tab hears of it and shows the same.
    const shown = async (tab: Page) =>
      (await tab.locator('[data-select-element-id="box-1"]').boundingBox())?.x;
    await page.bringToFront();
    await expect.poll(async () => (await shown(page)) === (await shown(other)), SAVED).toBe(true);
    for (const tab of [page, other]) {
      await expect(tab.locator('[data-sonner-toast]')).toHaveCount(0);
    }
  });
});

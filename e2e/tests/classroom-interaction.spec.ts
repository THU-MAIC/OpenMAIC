import { test, expect } from '../fixtures/base';
import { ClassroomPage } from '../pages/classroom.page';
import { createSettingsStorage } from '../fixtures/test-data/settings';
import { defaultTheme } from '../fixtures/test-data/slide-theme';
import {
  gotoSettled,
  seedServerDocument,
  setCurrentScene,
  uniqueStageId,
} from '../fixtures/server-seed';

const TEST_STAGE_PREFIX = 'e2e-test-stage';

const SETTINGS_STORAGE = createSettingsStorage({ sidebarCollapsed: false });

/** Seed a course with 3 slide scenes through the server, as this page's owner. */
async function seedDatabase(page: import('@playwright/test').Page): Promise<string> {
  // Inject settings before navigating so it's available immediately on load
  await page.addInitScript((settings) => {
    localStorage.setItem('maic:account:settings-storage', settings);
    localStorage.setItem('locale', 'en-US');
  }, SETTINGS_STORAGE);

  await gotoSettled(page, '/');

  const stageId = uniqueStageId(TEST_STAGE_PREFIX);
  const now = Date.now();
  // Scene content uses SlideContent shape: { type: 'slide', canvas: Slide }
  const makeSlideContent = (title: string, elId: string) => ({
    type: 'slide',
    canvas: {
      id: `slide-${elId}`,
      viewportSize: 1000,
      viewportRatio: 0.5625,
      theme: defaultTheme,
      elements: [
        {
          type: 'text',
          id: `el-${elId}`,
          content: title,
          left: 50,
          top: 50,
          width: 900,
          height: 100,
        },
      ],
    },
  });
  const titles = ['基本概念', '光反应', '暗反应'];
  await seedServerDocument(page, {
    stage: {
      id: stageId,
      name: '光合作用',
      description: '',
      style: 'professional',
      createdAt: now,
      updatedAt: now,
    },
    scenes: titles.map((title, order) => ({
      id: `scene-${order}`,
      stageId,
      type: 'slide',
      title,
      order,
      content: makeSlideContent(title, String(order)),
      createdAt: now,
      updatedAt: now,
    })),
    // Empty outlines = all scenes generated, no pending work
    outline: { outlines: [], createdAt: now, updatedAt: now },
  });
  return stageId;
}

test.describe('Classroom Interaction', () => {
  let stageId: string;

  test.beforeEach(async ({ page }) => {
    stageId = await seedDatabase(page);
  });

  test('loads classroom and switches scenes', async ({ page }) => {
    const classroom = new ClassroomPage(page);
    await classroom.goto(stageId);
    await classroom.waitForLoaded();

    // Sidebar shows 3 scenes
    await expect(classroom.sidebarScenes).toHaveCount(3, { timeout: 10_000 });

    // First scene title visible
    await expect(classroom.getSceneTitle(0)).toContainText('基本概念');

    // Click second scene
    await classroom.clickScene(1);

    // Verify second scene is now active — heading in the top bar shows the current scene name
    await expect(page.getByRole('heading', { name: '光反应' })).toBeVisible();
  });

  test('caps and restores the non-presentation roundtable draft height', async ({ page }) => {
    const classroom = new ClassroomPage(page);
    await classroom.goto(stageId);
    await classroom.waitForLoaded();

    await page.keyboard.press('T');
    const textarea = page.getByPlaceholder('Type your message...', { exact: true });
    const inputStage = page.getByTestId('roundtable-non-presentation-input-stage');
    await expect(textarea).toBeVisible();

    const readMetrics = () =>
      textarea.evaluate((element) => {
        const computedStyle = getComputedStyle(element);
        const containingPanel = element.closest<HTMLElement>(
          '[data-testid="roundtable-non-presentation-input-panel"]',
        );
        if (!containingPanel) {
          throw new Error('Could not find the non-presentation roundtable input panel');
        }

        const overflowHiddenCard = containingPanel.closest<HTMLElement>(
          '[data-testid="roundtable-non-presentation-card"]',
        );
        if (!overflowHiddenCard) {
          throw new Error('Could not find the roundtable overflow-hidden card');
        }

        const cardStyle = getComputedStyle(overflowHiddenCard);
        if (
          cardStyle.overflow !== 'hidden' ||
          cardStyle.overflowX !== 'hidden' ||
          cardStyle.overflowY !== 'hidden'
        ) {
          throw new Error('The roundtable clipping card must hide overflow');
        }

        const panelRect = containingPanel.getBoundingClientRect();
        const cardRect = overflowHiddenCard.getBoundingClientRect();
        return {
          computedHeight: computedStyle.height,
          computedMaxHeight: computedStyle.maxHeight,
          computedOverflowY: computedStyle.overflowY,
          computedFieldSizing: computedStyle.getPropertyValue('field-sizing'),
          inlineHeight: element.style.height,
          inlineFieldSizing: element.style.getPropertyValue('field-sizing'),
          boundingRectHeight: element.getBoundingClientRect().height,
          clientHeight: element.clientHeight,
          scrollHeight: element.scrollHeight,
          containingPanelHeight: panelRect.height,
          panelTop: panelRect.top,
          cardTop: cardRect.top,
          cardHeight: cardRect.height,
          cardOverflow: cardStyle.overflow,
        };
      });

    await expect(inputStage).toHaveCSS('transform', 'none');
    const initialMetrics = await readMetrics();
    const longDraft = Array.from({ length: 24 }, (_, index) => `Line ${index + 1}`).join('\n');

    await textarea.fill(longDraft);
    await expect.poll(async () => (await readMetrics()).inlineHeight).toBe('100px');
    const longDraftMetrics = await readMetrics();

    await test.info().attach('roundtable textarea pre-post metrics', {
      body: JSON.stringify({ initialMetrics, longDraftMetrics }, null, 2),
      contentType: 'application/json',
    });

    const metricSummary = JSON.stringify({ initialMetrics, longDraftMetrics });
    expect(
      longDraftMetrics.panelTop,
      `Roundtable input panel must stay inside its overflow-hidden card: ${metricSummary}`,
    ).toBeGreaterThanOrEqual(longDraftMetrics.cardTop);
    expect(longDraftMetrics.cardOverflow).toBe('hidden');
    expect(
      longDraftMetrics.computedFieldSizing,
      `Roundtable textarea metrics: ${metricSummary}`,
    ).not.toBe('content');
    expect(
      longDraftMetrics.inlineFieldSizing,
      `Roundtable textarea metrics: ${metricSummary}`,
    ).toBe('');
    expect(longDraftMetrics.inlineHeight).toBe('100px');
    expect(longDraftMetrics.computedMaxHeight).toBe('100px');
    expect(longDraftMetrics.computedOverflowY).toBe('auto');
    expect(longDraftMetrics.boundingRectHeight).toBeLessThanOrEqual(100);
    expect(longDraftMetrics.scrollHeight).toBeGreaterThan(longDraftMetrics.clientHeight);

    await textarea.fill('Short line');
    await expect
      .poll(async () => (await readMetrics()).clientHeight)
      .toBeLessThan(longDraftMetrics.clientHeight);
    await expect.poll(async () => (await readMetrics()).inlineHeight).not.toBe('100px');

    await textarea.fill(longDraft);
    await page.keyboard.press('Escape');
    await expect(textarea).toBeHidden();

    await page.keyboard.press('T');
    await expect(textarea).toBeVisible();
    await expect(textarea).toHaveValue(longDraft);
    await expect.poll(async () => (await readMetrics()).inlineHeight).toBe('100px');
  });

  test('keeps body spacing stable for header menus and settings modal', async ({ page }) => {
    const classroom = new ClassroomPage(page);
    await classroom.goto(stageId);
    await classroom.waitForLoaded();

    const initialBodySpacing = await page.evaluate(() => {
      const styles = getComputedStyle(document.body);
      return {
        paddingRight: styles.paddingRight,
        marginRight: styles.marginRight,
      };
    });

    const expectBodyScrollState = async (locked: boolean) => {
      await expect
        .poll(() =>
          page.evaluate(() => ({
            locked: document.body.hasAttribute('data-scroll-locked'),
            paddingRight: getComputedStyle(document.body).paddingRight,
            marginRight: getComputedStyle(document.body).marginRight,
          })),
        )
        .toEqual({
          locked,
          paddingRight: initialBodySpacing.paddingRight,
          marginRight: initialBodySpacing.marginRight,
        });
    };

    await page.getByRole('button', { name: 'EN', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'English' })).toBeVisible();
    await expectBodyScrollState(false);

    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: 'English' })).toBeHidden();

    await page.getByRole('button', { name: 'Theme' }).click();
    await expect(page.getByRole('menuitem', { name: 'Light' })).toBeVisible();
    await expectBodyScrollState(false);

    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: 'Light' })).toBeHidden();

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    await expectBodyScrollState(true);
  });
});

/** A second of silence. */
function silence(): string {
  const wav = Buffer.alloc(8044);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(8036, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(8000, 40);
  wav.fill(128, 44);
  return `data:audio/wav;base64,${wav.toString('base64')}`;
}

/** A course of a text page, a failed image, a video over a link, and a speaker. */
async function seedPagesWithControls(page: import('@playwright/test').Page) {
  await page.addInitScript((settings) => {
    localStorage.setItem('maic:account:settings-storage', settings);
    localStorage.setItem('locale', 'en-US');
  }, createSettingsStorage());
  await gotoSettled(page, '/');
  const id = uniqueStageId('e2e-page-controls');
  const now = Date.now();
  const at = new Date(now).toISOString();
  const run = `run-${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const middle = { left: 300, top: 180, width: 400, height: 225, rotate: 0 };
  const text = (content: string, top: number) => ({
    id: `text-${top}`,
    type: 'text',
    content,
    left: 80,
    top,
    width: 840,
    height: 60,
    rotate: 0,
    defaultFontName: 'Arial',
    defaultColor: '#333333',
  });
  const pages = {
    text: [text('<p style="text-align:center">Plants make sugar from light.</p>', 250)],
    image: [{ id: 'gen_img_1', type: 'image', src: 'gen_img_1', fixedRatio: true, ...middle }],
    video: [
      { id: 'clip', type: 'video', src: '/missing.mp4', autoplay: false, ...middle },
      text('<p style="text-align:center"><a href="https://example.com/more">More</a></p>', 440),
    ],
    speaker: [
      {
        ...{ id: 'sound', type: 'audio', src: silence(), color: '#5b8def' },
        ...{ loop: false, autoplay: false, fixedRatio: true },
        ...{ left: 475, top: 256, width: 50, height: 50, rotate: 0 },
      },
    ],
  };
  const retries: string[] = [];
  await page.route(`**/api/v1/generations/${run}/**`, (route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      retries.push(request.url());
      return route.fulfill({ status: 409, json: { error: { code: 'CONFLICT', message: '' } } });
    }
    if (request.url().includes('/events'))
      return route.fulfill({ contentType: 'text/event-stream', body: ': ok\n\n' });
    return route.fulfill({
      json: {
        id: run,
        state: 'completed',
        step: null,
        seq: 1,
        input: { requirement: 'x' },
        outline: null,
        agents: null,
        stageId: id,
        progress: { scenesTotal: 4, scenesCompleted: 4 },
        error: null,
        createdAt: at,
        updatedAt: at,
        media: {
          gen_img_1: {
            mediaType: 'image',
            status: 'failed',
            errorCode: 'ASSET_QUOTA_EXCEEDED',
            retryable: true,
          },
        },
      },
    });
  });
  await seedServerDocument(page, {
    stage: { id, name: 'Page controls', createdAt: now, updatedAt: now },
    scenes: Object.entries(pages).map(([name, elements], order) => ({
      id: `${id}-${name}`,
      stageId: id,
      type: 'slide',
      title: name,
      order,
      createdAt: now,
      updatedAt: now,
      content: {
        type: 'slide',
        canvas: {
          id: `${id}-${name}`,
          viewportSize: 1000,
          viewportRatio: 0.5625,
          theme: defaultTheme,
          elements,
        },
      },
      actions: [{ id: `say-${name}`, type: 'speech', text: 'Plants need light. '.repeat(60) }],
    })),
    outline: {
      outlines: [],
      createdAt: now,
      updatedAt: now,
      producer: 'server-job',
      producerRef: run,
    },
  });
  return { id, retries };
}

for (const phone of [false, true]) {
  test.describe(`A click on the page (${phone ? 'phone' : 'desktop'})`, () => {
    test.use({
      viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 800 },
      isMobile: phone,
      hasTouch: phone,
    });

    for (const name of ['text', 'image', 'video', 'speaker'] as const) {
      test(`plays and pauses, and leaves the controls of the page alone: ${name}`, async ({
        page,
        context,
        mockApi,
      }) => {
        await mockApi.mockModelSettings({ media: { image: 'seedream' } });
        await context.route('https://example.com/**', (route) => route.fulfill({ body: 'More' }));
        const { id, retries } = await seedPagesWithControls(page);
        await setCurrentScene(page, id, `${id}-${name}`);
        await gotoSettled(page, `/classroom/${id}`);

        const toggle = page.locator('[data-toolbar-control="play"]');
        const chrome = page.locator('.mobile-canvas-chrome');
        const flash = page.getByTestId('playback-flash');
        const press = (x: number, y: number) =>
          phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
        // By coordinates, so that whatever lies over a control gets the click.
        const pressOn = async (selector: string) => {
          const box = (await page.locator(selector).boundingBox())!;
          await press(box.x + box.width / 2, box.y + box.height / 2);
        };
        const control = {
          text: null,
          image: '[data-media-state="failed"] button',
          video: '.slide-element a[href]',
          speaker: '[data-audio-element] button',
        }[name];

        await expect(toggle).toHaveAccessibleName('Play');
        if (control) await expect(page.locator(control)).toBeVisible();
        const slide = (await page.locator('.slide-element').first().boundingBox())!;
        const middle = { x: slide.x + slide.width / 2, y: slide.y + slide.height / 2 };
        const nothingOverThePage = () =>
          page.evaluate(({ x, y }) => {
            const toolbar = document.querySelector('[data-toolbar-control="play"]');
            return !document
              .elementsFromPoint(x, y)
              .some((node) => node.querySelector('.lucide-play') && !node.contains(toolbar));
          }, middle);
        expect(await nothingOverThePage()).toBe(true);
        if (phone) await expect(chrome).toHaveAttribute('data-visible', 'false');

        for (const state of ['Pause', 'Play']) {
          await press(slide.x + slide.width * 0.05, middle.y);
          await expect(toggle).toHaveAccessibleName(state);
          if (phone) {
            await expect(chrome).toHaveAttribute('data-visible', 'true');
            await expect(chrome).toHaveAttribute('data-visible', 'false', { timeout: 3500 });
          }
          await expect(flash).toHaveCount(0);
          expect(await nothingOverThePage()).toBe(true);

          if (name === 'image') {
            const before = retries.length;
            await pressOn(control!);
            await expect.poll(() => retries.length).toBe(before + 1);
          } else if (name === 'video') {
            await pressOn('[data-video-element]');
            const opened = page.waitForEvent('popup');
            await pressOn(control!);
            await (await opened).close();
          } else if (name === 'speaker' && state === 'Play') {
            // While the lecture speaks, a sound of the page pauses it instead.
            await pressOn(control!);
            await expect(page.locator(control!)).toHaveAttribute('aria-pressed', 'true');
          }
          await expect(flash).toHaveCount(0);
          await expect(toggle).toHaveAccessibleName(state);
        }
      });
    }

    test('flashes what it did without taking the next click', async ({ page }) => {
      const { id } = await seedPagesWithControls(page);
      await gotoSettled(page, `/classroom/${id}`);
      const toggle = page.locator('[data-toolbar-control="play"]');
      await expect(toggle).toHaveAccessibleName('Play');
      const slide = (await page.locator('.slide-element').first().boundingBox())!;
      const press = () => {
        const at = [slide.x + slide.width / 2, slide.y + slide.height * 0.75] as const;
        return phone ? page.touchscreen.tap(...at) : page.mouse.click(...at);
      };
      // Hold the icon on the page, to click where it is.
      await page.addStyleTag({
        content: '[data-testid="playback-flash"] { animation-duration: 30s !important }',
      });
      const flash = page.getByTestId('playback-flash');
      await press();
      await expect(flash.locator('.lucide-play')).toBeVisible();
      await expect(toggle).toHaveAccessibleName('Pause');
      await press();
      await expect(flash.locator('.lucide-pause')).toBeVisible();
      await expect(toggle).toHaveAccessibleName('Play');
    });

    test('shows no flash with reduced motion', async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const { id } = await seedPagesWithControls(page);
      await gotoSettled(page, `/classroom/${id}`);
      const toggle = page.locator('[data-toolbar-control="play"]');
      await expect(toggle).toHaveAccessibleName('Play');
      await page.evaluate(() => {
        new MutationObserver(() => {
          if (document.querySelector('[data-testid="playback-flash"]'))
            document.documentElement.dataset.flashed = '';
        }).observe(document.body, { childList: true, subtree: true });
      });
      const slide = (await page.locator('.slide-element').first().boundingBox())!;
      const at = [slide.x + slide.width * 0.05, slide.y + slide.height / 2] as const;
      await (phone ? page.touchscreen.tap(...at) : page.mouse.click(...at));
      await expect(toggle).toHaveAccessibleName('Pause');
      expect(await page.evaluate(() => document.documentElement.dataset.flashed)).toBeUndefined();
    });
  });
}

/**
 * Seed courses through the server, the way the app itself stores them.
 *
 * Every course lives on the server behind the embedded persistence endpoint,
 * so a spec that needs a course adds it with the same `POST
 * /api/v1/courses/:id/create` the app uses for a course with its content.
 * `page.request` shares the page's cookie jar: the anonymous owner cookie the
 * first write mints is the one the page then browses with, so the seeded
 * course belongs to the browser under test.
 */
import { expect, type Page, type Request } from '@playwright/test';

// The workspace packages are ESM-only while Playwright loads specs as
// CommonJS, so they are imported dynamically where they are used.

export interface SeedDocument {
  readonly stage: { readonly id: string } & Record<string, unknown>;
  readonly scenes: ReadonlyArray<Record<string, unknown>>;
  readonly outline?: Record<string, unknown>;
}

/**
 * A course id no other test (or earlier run against the same database) holds.
 * Course ids are global on the server, and a course another owner created
 * cannot be written, so fixed ids would collide across parallel workers.
 */
export function uniqueStageId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Open a page and wait until its requests are answered and none has followed
 * for half a second. Unlike `networkidle`, this lets the notification stream
 * stay open: it only has to have been answered.
 */
export async function gotoSettled(page: Page, url: string): Promise<void> {
  const pending = new Set<Request>();
  let quietSince = Date.now();
  const answered = (request: Request) => {
    if (pending.delete(request)) quietSince = Date.now();
  };
  page.on('request', (request) => pending.add(request));
  page.on('requestfinished', answered);
  page.on('requestfailed', answered);
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === '/api/v1/notifications') answered(response.request());
  });
  await page.goto(url);
  await expect
    .poll(() => pending.size === 0 && Date.now() - quietSince >= 500, { timeout: 20_000 })
    .toBe(true);
}

/** Send one command of the Runtime contract; it may still be starting with the web server. */
async function command(page: Page, path: string, data: object) {
  const headers = { 'idempotency-key': crypto.randomUUID() };
  for (let attempt = 1; ; attempt += 1) {
    const response = await page.request.post(path, { headers, data });
    if (response.status() !== 503 || attempt === 20) return response;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * Store one course as the page's owner. A course that is already there gets the
 * pages of `document`, as an edit made elsewhere.
 */
export async function seedServerDocument(page: Page, document: SeedDocument): Promise<void> {
  const { DSL_VERSION } = await import('@openmaic/dsl');
  const at = `/api/v1/courses/${encodeURIComponent(document.stage.id)}`;
  let response = await command(page, `${at}/create`, { dslVersion: DSL_VERSION, ...document });
  if (response.status() === 409) {
    const { scenes } = (await (await page.request.get(`${at}/snapshot`)).json()) as {
      scenes: Array<{ id: string }>;
    };
    const ids = new Set(document.scenes.map(({ id }) => id));
    response = await command(page, `${at}/edit`, {
      scenes: document.scenes.map((content) => ({ id: content.id, content })),
      removed: scenes.map(({ id }) => id).filter((id) => !ids.has(id)),
    });
  }
  if (!response.ok()) {
    throw new Error(
      `Seeding course ${document.stage.id} failed: HTTP ${response.status()} ${await response.text()}`,
    );
  }
}

/** Read one course document back as the page's owner, or null when it does not exist. */
export async function readServerDocument(
  page: Page,
  stageId: string,
): Promise<{ stage: Record<string, unknown>; scenes: Array<Record<string, unknown>> } | null> {
  const response = await page.request.get(
    `/api/persistence/documents/${encodeURIComponent(stageId)}`,
  );
  if (response.status() === 404) return null;
  if (!response.ok()) {
    throw new Error(`Reading course ${stageId} failed: HTTP ${response.status()}`);
  }
  return response.json();
}

/** Remember which scene the editor opens a course on (device-local state). */
export async function setCurrentScene(page: Page, stageId: string, sceneId: string): Promise<void> {
  await page.evaluate(
    ({ stageId, sceneId }) => {
      localStorage.setItem(
        `maic:device:editor-current-scene:${stageId}`,
        JSON.stringify({ sceneId, updatedAt: new Date().toISOString() }),
      );
    },
    { stageId, sceneId },
  );
}

/**
 * Store bytes in the page owner's asset pool and return the allocated id, the
 * reference a seeded document holds. Goes through the package's own HTTP
 * client, carried over `page.request` so it shares the page's owner cookie.
 */
export async function seedServerAsset(
  page: Page,
  bytes: Uint8Array,
  contentType: string,
): Promise<string> {
  const { HttpAssetStore } = await import('@openmaic/storage/asset/http');
  const store = new HttpAssetStore({
    baseUrl: '/api/persistence',
    fetch: async (input, init) => {
      const body =
        init?.body === undefined || init.body === null
          ? undefined
          : Buffer.from(await new Response(init.body).arrayBuffer());
      const response = await page.request.fetch(String(input), {
        method: init?.method ?? 'GET',
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        ...(body === undefined ? {} : { data: body }),
      });
      return new Response(response.status() === 204 ? null : await response.body(), {
        status: response.status(),
        headers: response.headers(),
      });
    },
  });
  return store.put(new Blob([bytes], { type: contentType }), { contentType });
}

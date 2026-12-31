/**
 * Browser tabs over the app's own web routes and a real Runtime on PostgreSQL.
 * Each tab has its own copy of the client modules, so two tabs share nothing
 * but the server and their cookie, as in a browser. Between a tab and the
 * routes is a network a test can cut, slow down or let lose an answer.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { vi } from 'vitest';

import * as persistence from '@/runtime/routes/persistence';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import type { Scene, Stage } from '@/lib/types/stage';
import { throughWebServer } from '../helpers/web-server';

type Handler = (req: Request) => Promise<Response>;

export interface Exchange {
  readonly method: string;
  readonly path: string;
  readonly keepalive: boolean;
}

export interface Network {
  /** No request leaves the tab. */
  offline: boolean;
  /** How many of the next writes reach the server without their answer coming back. */
  loseAnswers: number;
  /** Awaited before a request reaches the server. */
  before?: (exchange: Exchange) => Promise<void> | void;
  readonly sent: Exchange[];
}

/** What the tabs of one browser share on the device. */
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  };
}

/** The tab whose code is running: its timers and promises keep it. */
const running = new AsyncLocalStorage<typeof fetch>();
const serverFetch = globalThis.fetch;
const contract = { GET: throughWebServer, POST: throughWebServer };

/** Requests of a tab go through its network; the server's own go out as they are. */
export function installTabFetch(): void {
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('fetch', ((input: RequestInfo | URL, init?: RequestInit) =>
    (running.getStore() ?? serverFetch)(input, init)) as typeof fetch);
}

type Leaving = 'open' | 'unloading' | 'gone';

function networkFetch(network: Network, cookie: () => string, leaving: () => Leaving) {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    // Once the page is gone nothing new leaves it.
    if (leaving() === 'gone') return new Promise<Response>(() => {});
    const url = new URL(String(input), 'http://localhost');
    const method = (init.method ?? 'GET').toUpperCase();
    const exchange = { method, path: url.pathname + url.search, keepalive: !!init.keepalive };
    network.sent.push(exchange);
    await network.before?.(exchange);
    // An unload aborts every request that is not keepalive.
    if (leaving() !== 'open' && !exchange.keepalive) return new Promise<Response>(() => {});
    if (network.offline) throw new TypeError('Failed to fetch');
    const headers = new Headers(init.headers);
    headers.set('cookie', cookie());
    const routes = (
      url.pathname.startsWith('/api/v1/')
        ? contract
        : url.pathname.startsWith('/api/persistence/')
          ? persistence
          : {}
    ) as Partial<Record<string, Handler>>;
    const handler = routes[method];
    if (!handler) return Response.json({}, { status: 404 });
    const request = new Request(url, { method, headers, body: init.body });
    const response = await running.exit(() => handler(request));
    if (method !== 'GET' && network.loseAnswers > 0) {
      network.loseAnswers -= 1;
      throw new TypeError('Failed to fetch');
    }
    return response;
  }) as typeof fetch;
}

export interface Tab {
  readonly network: Network;
  readonly stage: typeof import('@/lib/store/stage');
  /** Run something as this tab. */
  run<T>(work: () => T): T;
  /** Open the course as the classroom does. */
  open(stageId: string): Promise<void>;
  /** The pages on screen, in order. */
  pages(): Scene[];
  title(sceneId: string): string | undefined;
  retitle(sceneId: string, title: string): void;
  add(sceneId: string, after: string): void;
  remove(sceneId: string): void;
  reorder(sceneIds: readonly string[]): void;
  /** Save until nothing waits, through failures. */
  settle(): Promise<void>;
  /** Close the tab: what the page does while it unloads, and nothing after it. */
  close(): { asked: boolean };
}

export async function openTab(cookie: () => string): Promise<Tab> {
  const network: Network = { offline: false, loseAnswers: 0, sent: [] };
  let leaving: Leaving = 'open';
  const tabFetch = networkFetch(network, cookie, () => leaving);
  const run = <T>(work: () => T): T => running.run(tabFetch, work);
  const stage = await run(async () => {
    vi.resetModules();
    const { HttpDocumentStore } = await import('@openmaic/storage');
    const { configureDocumentStorage } = await import('@/lib/document-store/store');
    configureDocumentStorage({
      store: ({ validateScene, validateStage }) =>
        new HttpDocumentStore({
          baseUrl: 'http://localhost/api/persistence',
          fetch: tabFetch,
          validateScene,
          validateStage,
        }) as never,
    });
    return import('@/lib/store/stage');
  });
  const state = () => stage.useStageStore.getState();
  return {
    network,
    stage,
    run,
    open: (stageId) => run(() => state().loadFromStorage(stageId)),
    pages: () => [...state().scenes].sort((a, b) => a.order - b.order),
    title: (sceneId) => state().scenes.find(({ id }) => id === sceneId)?.title,
    retitle: (sceneId, title) => run(() => state().updateScene(sceneId, { title })),
    add: (sceneId, after) =>
      run(() => state().insertSceneAfter(after, page(state().stage!.id, sceneId, 0))),
    remove: (sceneId) => run(() => state().deleteScene(sceneId)),
    reorder: (sceneIds) =>
      run(() => {
        const byId = new Map(state().scenes.map((scene) => [scene.id, scene]));
        state().setScenes(sceneIds.map((id, index) => ({ ...byId.get(id)!, order: index + 1 })));
      }),
    settle: () =>
      run(async () => {
        let last: unknown;
        for (let attempt = 0; attempt < 20; attempt += 1) {
          try {
            await stage.flushStageSave();
            return;
          } catch (error) {
            // As the page does: the change stays queued and is tried again.
            last = error;
          }
        }
        throw last;
      }),
    close: () =>
      run(() => {
        let asked = false;
        stage.handleBeforeUnload({ preventDefault: () => void (asked = true) });
        leaving = 'unloading';
        // Promises settled by the handler still run before the page is gone.
        setImmediate(() => (leaving = 'gone'));
        return { asked };
      }),
  };
}

export const page = (stageId: string, id: string, order: number, title = `Page ${id}`): Scene =>
  ({
    id,
    stageId,
    type: 'quiz',
    title,
    order,
    content: { type: 'quiz', questions: [] },
  }) as unknown as Scene;

/** What the server holds, read past the routes. */
export async function storedCourse(ownerId: string, stageId: string) {
  const store = await getOwnerScopedDocumentStore(ownerId);
  const document = await store.loadDocument(stageId);
  const scenes = [...(document?.scenes ?? [])].sort((a, b) => a.order - b.order) as Scene[];
  return {
    ids: scenes.map(({ id }) => id),
    titles: Object.fromEntries(scenes.map(({ id, title }) => [id, title])),
    scenes,
    stage: document?.stage as Stage | undefined,
  };
}

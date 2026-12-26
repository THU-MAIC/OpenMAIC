import type { Page, Route } from '@playwright/test';
import { mockOutlines } from './test-data/scene-outlines';
import { seedServerDocument, uniqueStageId } from './server-seed';
import { createMockScene } from './test-data/generated-scene';
import {
  createModelSettingsView,
  DEFAULT_MODEL_SETTINGS,
  type ModelSettingsOptions,
} from './test-data/model-settings';

/**
 * Wraps Playwright's page.route() to mock OpenMAIC API endpoints.
 * Supports both JSON and SSE (text/event-stream) responses.
 */
export class MockApi {
  constructor(private page: Page) {}

  /**
   * Answer the workspace model settings (`/api/v1/model-settings`): what the
   * app reads, and a change that sets the course model (the toolbar picker). The
   * one-time import of browser settings finds nothing to do (404).
   */
  async mockModelSettings(options: ModelSettingsOptions = DEFAULT_MODEL_SETTINGS) {
    let current = { ...options };
    await this.page.route('**/api/model-config/import', (route) =>
      route.fulfill({ status: 404, body: 'Not found' }),
    );
    let seq = 1;
    await this.page.route('**/api/v1/model-settings', (route) =>
      route.fulfill({ json: { ...createModelSettingsView(current), seq } }),
    );
    await this.page.route('**/api/v1/model-settings/update', async (route) => {
      const body = route.request().postDataJSON() as {
        change?: { kind?: string; set?: Record<string, unknown> };
      };
      const llm = body.change?.kind === 'slots' ? body.change.set?.llm : undefined;
      if (typeof llm === 'string') current = { ...current, llm };
      seq += 1;
      const resource = { type: 'model-settings', id: 'model-settings' };
      const idempotencyKey = route.request().headers()['idempotency-key'];
      await route.fulfill({
        status: 202,
        json: { idempotencyKey, duplicate: false, resource, seq },
      });
    });
  }

  /**
   * A scripted server-side generation run behind `/api/v1/**`
   * (see {@link MockGenerationRun}).
   */
  async mockGenerationRun(options: MockRunOptions = {}): Promise<MockGenerationRun> {
    const run = new MockGenerationRun(this.page, options);
    await run.install();
    return run;
  }

  /**
   * The owner's material library (`/api/v1/materials/**`) and the material
   * policy: an uploaded material is `running` until it was read
   * `pollsUntilReady` times, and then `done`, or `failed` with the reason code
   * `failWith`. The notification stream ends each time it caught up, so the
   * page joins it again every second and reads its materials.
   */
  async mockMaterials(options: { pollsUntilReady?: number; failWith?: string } = {}) {
    const materials = new Map<
      string,
      { name: string; mimeType: string; bytes: number; uploaded: boolean; polls: number }
    >();
    const deleted: string[] = [];
    const snapshot = (id: string) => {
      const { uploaded, polls, ...material } = materials.get(id)!;
      const settled = uploaded && polls >= (options.pollsUntilReady ?? 2);
      return {
        id,
        seq: 1,
        ...material,
        originalName: material.name,
        folderId: null,
        createdAt: 1,
        images: [],
        ...(uploaded ? {} : { upload: { partBytes: 8 * 1024 * 1024, expiresAt: 1, parts: [] } }),
        ...(!settled
          ? { processing: uploaded ? 'running' : 'idle' }
          : options.failWith
            ? {
                processing: 'failed',
                failure: {
                  message: 'The file could not be processed',
                  reasonCode: options.failWith,
                },
              }
            : { processing: 'done', textChars: 1200, pageCount: 3 }),
      };
    };
    await this.page.route('**/api/v1/generation-options', (route) =>
      route.fulfill({
        json: {
          success: true,
          materials: {
            formats: [
              { mime: 'text/plain', extensions: ['.txt'] },
              { mime: 'application/pdf', extensions: ['.pdf'] },
            ],
            maxCount: 5,
            maxTotalBytes: 150 * 1024 * 1024,
            maxDocumentBytes: 50 * 1024 * 1024,
            maxMediaBytes: 200 * 1024 * 1024,
          },
        },
      }),
    );
    await this.page.route('**/api/v1/notifications**', (route) =>
      route.fulfill({ contentType: 'text/event-stream', body: CAUGHT_UP }),
    );
    await this.page.route('**/api/v1/materials**', async (route) => {
      const request = route.request();
      const [, , , , id = '', action] = new URL(request.url()).pathname.split('/');
      const accepted = (accepted: string) =>
        route.fulfill({
          status: 202,
          json: { accepted: true, resource: { type: 'material', id: accepted } },
        });
      if (!id && request.method() === 'POST') {
        const { name, mimeType, bytes } = request.postDataJSON();
        const created = `mat_${crypto.randomUUID()}`;
        materials.set(created, { name, mimeType, bytes, uploaded: false, polls: 0 });
        return accepted(created);
      }
      const material = materials.get(id);
      if (!material) {
        const error = { code: 'NOT_FOUND', message: 'Not found' };
        return route.fulfill({ status: 404, json: { error } });
      }
      if (action === 'parts') {
        return route.fulfill({ json: { number: 1, bytes: material.bytes, sha256: '' } });
      }
      if (action === 'complete') material.uploaded = true;
      if (action === 'delete') {
        materials.delete(id);
        deleted.push(id);
      }
      if (action !== 'snapshot') return accepted(id);
      const json = snapshot(id);
      if (material.uploaded) material.polls += 1;
      return route.fulfill({ json });
    });
    return { materials, deleted };
  }

  /** Set up API mocks for the generation flow. Note: model settings are already mocked by the base fixture. */
  async setupGenerationMocks(options: MockRunOptions = {}) {
    return this.mockGenerationRun(options);
  }
}

/** A notification stream that ends once it caught up, to be joined again a second later. */
const CAUGHT_UP = `retry: 1000\nevent: caught_up\ndata: ${JSON.stringify({ type: 'caught_up', from: 0, seq: 1 })}\n\n`;

type RunEventFrame = { seq: number; type: string; data: Record<string, unknown> };

export interface MockRunOptions {
  outlines?: typeof mockOutlines;
  /** The first scene fails after confirmation: the run pauses until Retry. */
  failFirstScene?: boolean;
  /** The owner is at the limit on active runs: a start is refused. */
  atRunLimit?: boolean;
  /** How long the run takes between its scripted steps (ms). */
  stepMs?: number;
  /** Test-controlled barrier before the streamed outline becomes ready. */
  beforeOutlineReady?: Promise<void>;
  /** Test-controlled barrier after the first scene, before generation completes. */
  afterFirstScene?: Promise<void>;
  /** Test-controlled barrier after the last scene, before completion. */
  beforeComplete?: Promise<void>;
  /** How long a `countdown` run's outline waits before the run confirms it (ms). */
  countdownMs?: number;
}

/** The body of the start request a run was created from. */
export type MockRunInput = Record<string, unknown>;

/**
 * A run as the server keeps it, scripted: starting it streams the outline
 * item by item after the page attached and waits for confirmation;
 * confirming (checked against the outline revision, idempotent by
 * its `Idempotency-Key`) writes the first scene's course (produced by the run, so the
 * classroom follows it), then the second scene while the classroom is open,
 * then completes. The event stream answers from its cursor (`afterSeq` /
 * `Last-Event-ID`) and the owner's list and notifications show the run while
 * it is active.
 */
export class MockGenerationRun {
  readonly id = `run-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  readonly stageId = uniqueStageId('e2e-run');
  started = false;
  confirmations: Array<Record<string, unknown>> = [];
  retries: Array<Record<string, unknown>> = [];
  holds: Array<Record<string, unknown>> = [];
  private autoConfirmAt: string | null = null;
  private autoConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly answered = new Map<string, { status: number; body: unknown }>();
  private events: RunEventFrame[] = [];
  private state = 'preparing';
  private step: string | null = null;
  private outline: Record<string, unknown> | null = null;
  private revision = 0;
  private courseStageId: string | null = null;
  private scenesDone = 0;
  private error: Record<string, unknown> | null = null;
  input: MockRunInput = {};
  private readonly outlines: typeof mockOutlines;
  private readonly stepMs: number;

  constructor(
    private readonly page: Page,
    private readonly options: MockRunOptions = {},
  ) {
    this.outlines = options.outlines ?? mockOutlines;
    this.stepMs = options.stepMs ?? 150;
  }

  private push(type: string, data: Record<string, unknown> = {}) {
    this.events.push({ seq: this.events.length + 1, type, data });
    if (type === 'state') {
      this.state = data.state as string;
      this.step = (data.step as string | null) ?? null;
    }
    if (type === 'step_started') this.step = data.step as string;
  }

  private later(steps: Array<() => void | Promise<void>>) {
    void (async () => {
      for (const step of steps) {
        await new Promise((resolve) => setTimeout(resolve, this.stepMs));
        // The test is over: its run stops with it.
        if (this.page.isClosed()) return;
        try {
          await step();
        } catch (error) {
          if (this.page.isClosed()) return;
          throw error;
        }
      }
    })().catch((error) => {
      console.error('Scripted run step failed:', error);
    });
  }

  /** The run confirms its outline itself at the deadline, unless held first. */
  private startCountdown() {
    const delay = this.options.countdownMs ?? 2500;
    this.autoConfirmAt = new Date(Date.now() + delay).toISOString();
    this.push('outline_review', { outlineReview: 'countdown', autoConfirmAt: this.autoConfirmAt });
    this.autoConfirmTimer = setTimeout(() => {
      this.autoConfirmTimer = null;
      if (this.page.isClosed() || this.state !== 'awaiting_outline_confirmation') return;
      this.autoConfirmAt = null;
      this.autoConfirmations += 1;
      this.push('outline_confirmed', { revision: this.revision, edited: false, automatic: true });
      this.generate();
    }, delay);
  }

  /** Confirmations the run made itself. */
  autoConfirmations = 0;

  private hold(body: Record<string, unknown>) {
    this.holds.push(body);
    const before =
      this.state === 'awaiting_outline_confirmation' ||
      (!this.outline && ['preparing', 'outlining'].includes(this.state));
    if (!before)
      return this.conflict(`The run is ${this.state}: its outline was already confirmed`);
    if (this.input.outlineReview === 'countdown') {
      this.input = { ...this.input, outlineReview: 'wait' };
      if (this.autoConfirmTimer) clearTimeout(this.autoConfirmTimer);
      this.autoConfirmTimer = null;
      this.autoConfirmAt = null;
      this.push('outline_review', { outlineReview: 'wait', autoConfirmAt: null });
    }
    return { status: 202, body: this.receipt() };
  }

  /** Move the outline to a new revision, as an edit confirmed in another tab would. */
  confirmElsewhere() {
    this.revision += 1;
    this.push('outline_confirmed', { revision: this.revision, edited: true });
    this.push('state', { state: 'generating', step: null });
  }

  snapshot() {
    return {
      id: this.id,
      state: this.state,
      step: this.step,
      seq: this.events.length,
      input: this.input,
      outline: this.outline ? { ...this.outline, revision: this.revision } : null,
      agents: null,
      stageId: this.courseStageId,
      progress: {
        scenesTotal: this.outline ? this.outlines.length : 0,
        scenesCompleted: this.scenesDone,
      },
      error: this.error,
      ...(this.autoConfirmAt ? { outlineAutoConfirmAt: this.autoConfirmAt } : {}),
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      media: {},
    };
  }

  private active() {
    return this.started && this.state !== 'completed' && this.state !== 'ended';
  }

  async install() {
    await this.attach(this.page);
  }

  /** Serve this run to another page too (a second tab of the same owner). */
  async attach(page: Page) {
    await page.route('**/api/v1/**', (route) => this.handle(route));
  }

  private async handle(route: Route) {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace('/api/v1', '');
    // The settings are answered apart (see mockModelSettings).
    if (path.startsWith('/model-settings')) return route.fallback();
    // The course library is the server's own, with the courses a spec seeded, and so
    // are agents and skills. Materials and what a generation can use are its own
    // too, or `mockMaterials`'.
    if (/^\/(courses|folders|materials|agents|skills|generation-options)(\/|$)/.test(path)) {
      return route.fallback();
    }
    const method = request.method();
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const sse = (body: string) =>
      route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        body,
      });
    const limits = { maxActive: 2, maxWaiting: 10 };

    if (path === '/generations' && method === 'POST') {
      if (this.options.atRunLimit) {
        const message = 'At most 2 courses may be generated at once';
        return json({ error: { code: 'ACTIVE_RUN_LIMIT', message } }, 429);
      }
      this.input = {
        outlineReview: 'wait',
        ...(request.postDataJSON() as Record<string, unknown>),
      };
      this.started = true;
      this.push('state', { state: 'preparing', step: null });
      // The outline streams after the page attached, item by item.
      this.later([
        () => {
          this.push('state', { state: 'outlining', step: 'outline' });
          this.push('step_started', { step: 'outline' });
        },
        ...this.outlines.map((outline, index) => () => {
          this.push('outline_item', { index, outline });
        }),
        async () => {
          await this.options.beforeOutlineReady;
          if (this.page.isClosed()) return;
          this.revision = 1;
          this.outline = {
            outlines: this.outlines,
            languageDirective: 'Use Chinese for the generated course.',
            courseTitle: 'Mock Course',
            taskEngineMode: false,
          };
          this.push('step_completed', { step: 'outline' });
          this.push('outline_ready', { revision: 1, outline: { ...this.outline, revision: 1 } });
          this.push('state', { state: 'awaiting_outline_confirmation', step: null });
          if (this.input.outlineReview === 'countdown') this.startCountdown();
        },
      ]);
      return json(this.receipt(), 202);
    }
    if (path === '/generations') {
      return json({ generations: this.active() ? [this.snapshot()] : [], limits });
    }
    if (path === '/notifications') {
      return sse(CAUGHT_UP);
    }
    if (!path.startsWith(`/generations/${this.id}/`)) {
      return json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404);
    }
    if (path.endsWith('/events')) {
      const cursor = Number(
        request.headers()['last-event-id'] ?? url.searchParams.get('afterSeq') ?? 0,
      );
      const frames = this.events
        .filter((event) => event.seq > cursor)
        .map(
          (event) =>
            `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify({ generationId: this.id, ts: 0, ...event })}\n\n`,
        )
        .join('');
      const caughtUp = `event: caught_up\ndata: ${JSON.stringify({ type: 'caught_up', seq: this.events.length })}\n\n`;
      return sse(`retry: 200\n${frames}${caughtUp}`);
    }
    if (method === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      const key = request.headers()['idempotency-key'] ?? '';
      const repeated = this.answered.get(key);
      if (repeated) return json(repeated.body, repeated.status);
      const answer = path.endsWith('/confirm-outline')
        ? await this.confirm(body)
        : path.endsWith('/hold-outline')
          ? this.hold(body)
          : path.endsWith('/retry')
            ? this.retry(body)
            : { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not found' } } };
      this.answered.set(key, answer);
      return json(answer.body, answer.status);
    }
    return json(this.snapshot());
  }

  private receipt() {
    return {
      idempotencyKey: 'mock',
      duplicate: false,
      resource: { type: 'generation', id: this.id },
      seq: this.events.length,
      state: this.state,
    };
  }

  private conflict(message: string) {
    return {
      status: 409,
      body: { error: { code: 'RUN_STATE_CONFLICT', message } },
    };
  }

  private async confirm(body: Record<string, unknown>) {
    this.confirmations.push(body);
    if (this.state !== 'awaiting_outline_confirmation') {
      return this.conflict(`The run is ${this.state}, not waiting for its outline`);
    }
    if (body.outlineRevision !== this.revision) {
      return this.conflict(`The outline is at revision ${this.revision}`);
    }
    const outlines = (body.outlines as typeof mockOutlines | undefined) ?? this.outlines;
    if (body.outlines) this.revision += 1;
    this.outline = { ...this.outline!, outlines };
    if (this.autoConfirmTimer) clearTimeout(this.autoConfirmTimer);
    this.autoConfirmTimer = null;
    this.autoConfirmAt = null;
    this.push('outline_confirmed', { revision: this.revision, edited: !!body.outlines });
    this.generate();
    return { status: 202, body: this.receipt() };
  }

  /** The confirmed outline goes on to the scenes. */
  private generate() {
    this.push('state', { state: 'generating', step: null });
    this.push('step_started', { step: 'scene:0:content' });
    if (this.options.failFirstScene) {
      this.later([() => this.pause('scene:0:content')]);
    } else {
      this.later(this.sceneSteps());
    }
  }

  private pause(step: string) {
    this.error = {
      step,
      message: 'injected',
      errorCode: 'UPSTREAM_ERROR',
      statusCode: 503,
      failureSeq: this.events.length + 1,
    };
    this.push('step_failed', {
      step,
      message: 'injected',
      errorCode: 'UPSTREAM_ERROR',
      statusCode: 503,
    });
    this.push('state', { state: 'paused', step });
  }

  private retry(body: Record<string, unknown>) {
    this.retries.push(body);
    if (this.state !== 'paused') return this.conflict(`The run is ${this.state}, not paused`);
    this.error = null;
    this.push('state', { state: 'generating', step: this.step });
    this.later([
      () => this.push('step_started', { step: 'scene:0:content' }),
      ...this.sceneSteps(),
    ]);
    return { status: 202, body: this.receipt() };
  }

  /** The first scene's course, then the second scene while the classroom is open, then completion. */
  private sceneSteps(): Array<() => Promise<void> | void> {
    return [
      async () => {
        await this.storeCourse(1);
        this.push('course_created', { stageId: this.stageId });
        this.push('scene_ready', { index: 0, sceneId: 'scene-0', order: 0 });
      },
      // Tests asserting in-progress UI can hold this boundary until the page is ready.
      () => this.options.afterFirstScene ?? new Promise((resolve) => setTimeout(resolve, 1_500)),
      async () => {
        this.push('step_started', { step: 'scene:1:content' });
        await this.storeCourse(2);
        this.push('scene_ready', { index: 1, sceneId: 'scene-1', order: 1 });
      },
      () => this.options.beforeComplete ?? new Promise((resolve) => setTimeout(resolve, 500)),
      () => {
        this.push('completed', { stageId: this.stageId });
        this.push('state', { state: 'completed', step: null });
      },
    ];
  }

  /** The course as the run writes it: produced by the run, growing scene by scene. */
  private async storeCourse(sceneCount: number) {
    const scene = createMockScene(this.stageId);
    const scenes = Array.from({ length: sceneCount }, (_, index) => ({
      ...scene,
      id: `scene-${index}`,
      order: index,
      title: index === 0 ? scene.title : `${scene.title} (${index + 1})`,
    }));
    await seedServerDocument(this.page, {
      stage: {
        id: this.stageId,
        name: 'Mock Course',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      scenes,
      outline: {
        outlines: this.outline?.outlines ?? this.outlines,
        generationComplete: false,
        producer: 'server-job',
        producerRef: this.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    this.courseStageId = this.stageId;
    this.scenesDone = sceneCount;
  }
}

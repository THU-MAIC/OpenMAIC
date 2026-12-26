/**
 * Courses as the Runtime serves and edits them, in memory: the reads of the
 * course sync and the edit and rename commands, with the rules of
 * `lib/server/courses/edit.ts` that a client can see. For suites that drive the
 * browser side; `tests/course-saving` runs the same client on the real thing.
 */
import { DSL_VERSION } from '@openmaic/dsl';

import type { Scene, Stage } from '@/lib/types/stage';
import type { EditCourseBody } from '@/runtime/contract/generated/sdk';

interface FakePage {
  scene: Scene;
  seq: number;
}

interface FakeCourse {
  stage: Stage;
  outline?: Record<string, unknown>;
  seq: number;
  readonly pages: Map<string, FakePage>;
}

export interface FakeExchange {
  readonly kind: 'snapshot' | 'scenes' | 'edit' | 'rename';
  readonly courseId: string;
  readonly keepalive: boolean;
}

const copy = <T>(value: T): T => structuredClone(value);

/** An answer of the Runtime that says why not. */
export const refusal = (status: number, code: string) =>
  Response.json({ error: { code, message: code } }, { status });

function patch<T extends object>(target: T, fields: Record<string, unknown> | undefined): T {
  const entries = Object.entries({ ...target, ...fields }).filter(([, value]) => value !== null);
  return Object.fromEntries(entries) as T;
}

export class FakeCourseRuntime {
  readonly courses = new Map<string, FakeCourse>();
  /** Every exchange that reached the server, in order. */
  readonly exchanges: FakeExchange[] = [];
  /** The edits that arrived, refused ones included. */
  readonly edits: EditCourseBody[] = [];
  readonly renames: string[] = [];
  /** Awaited before a request is handled; an answer it gives is the answer, what it throws is a network failure. */
  before?: (exchange: FakeExchange) => Promise<Response | void> | Response | void;
  /** Awaited once a request was handled, before its answer goes back. */
  after?: (exchange: FakeExchange) => Promise<void> | void;
  private readonly answers = new Map<string, () => Response>();

  /** Store a course, as if it had been made before the test. */
  seed(stage: Stage, scenes: readonly Scene[], outline?: object): void {
    this.courses.set(stage.id, {
      stage: copy(stage),
      outline: outline && { ...outline },
      seq: 1,
      pages: new Map(scenes.map((scene) => [scene.id, { scene: copy(scene), seq: 1 }])),
    });
  }

  /** Someone else writes a page. */
  putScene(courseId: string, scene: Scene): void {
    const course = this.course(courseId);
    course.seq += 1;
    course.pages.set(scene.id, { scene: copy(scene), seq: course.seq });
  }

  /** Someone else removes a page. */
  removeScene(courseId: string, sceneId: string): void {
    const course = this.course(courseId);
    if (!course.pages.delete(sceneId)) return;
    course.seq += 1;
  }

  /** Someone else changes the course itself. */
  putStage(courseId: string, fields: Partial<Stage>): void {
    const course = this.course(courseId);
    course.stage = { ...course.stage, ...copy(fields) };
    course.seq += 1;
  }

  stage(courseId: string): Stage {
    return copy(this.course(courseId).stage);
  }

  outline(courseId: string): Record<string, unknown> | undefined {
    return copy(this.course(courseId).outline);
  }

  scenes(courseId: string): Scene[] {
    return [...this.course(courseId).pages.values()]
      .map(({ scene }) => copy(scene))
      .sort((a, b) => a.order - b.order);
  }

  scene(courseId: string, sceneId: string): Scene | undefined {
    return copy(this.course(courseId).pages.get(sceneId)?.scene);
  }

  /** The edits that arrived, without the reads. */
  count(kind: FakeExchange['kind']): number {
    return this.exchanges.filter((exchange) => exchange.kind === kind).length;
  }

  /** What `getDocumentStore().loadDocument` answers. */
  readonly loadDocument = async (courseId: string) => {
    if (!this.courses.has(courseId)) return null;
    return {
      dslVersion: DSL_VERSION,
      stage: this.stage(courseId),
      scenes: this.scenes(courseId),
      outline: this.outline(courseId),
    };
  };

  /** To stand in for the global `fetch`. */
  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input), 'http://test');
    const [, id, kind] = /\/api\/v1\/courses\/([^/]+)\/(\w+)$/.exec(url.pathname) ?? [];
    if (!id || !['snapshot', 'scenes', 'edit', 'rename'].includes(kind!)) {
      return refusal(404, 'NOT_FOUND');
    }
    const exchange: FakeExchange = {
      kind: kind as FakeExchange['kind'],
      courseId: decodeURIComponent(id),
      keepalive: !!init.keepalive,
    };
    this.exchanges.push(exchange);
    const answered = await this.before?.(exchange);
    if (answered) return answered;
    const answer = this.handle(exchange, url, init);
    await this.after?.(exchange);
    return answer;
  };

  private course(courseId: string): FakeCourse {
    const course = this.courses.get(courseId);
    if (!course) throw new Error(`No course ${courseId}`);
    return course;
  }

  private handle({ kind, courseId }: FakeExchange, url: URL, init: RequestInit): Response {
    const course = this.courses.get(courseId);
    if (!course) return refusal(404, 'NOT_FOUND');
    if (kind === 'snapshot') {
      return Response.json({
        id: courseId,
        name: course.stage.name,
        owned: true,
        seq: course.seq,
        scenes: [...course.pages.values()].map(({ scene, seq }) => ({
          id: scene.id,
          order: scene.order,
          seq,
          title: scene.title,
          type: scene.type,
        })),
      });
    }
    if (kind === 'scenes') {
      const ids = (url.searchParams.get('ids') ?? '').split(',');
      const pages = ids.flatMap((id) => course.pages.get(id) ?? []);
      return Response.json({
        scenes: pages.map(({ scene, seq }) => ({ id: scene.id, seq, content: scene })),
        remaining: [],
      });
    }
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const key = new Headers(init.headers).get('idempotency-key') ?? '';
    if (kind === 'rename') {
      const known = this.answers.get(key);
      if (known) return known();
      this.renames.push(String(body.name));
      this.putStage(courseId, { name: String(body.name) });
    } else {
      this.edits.push(body as EditCourseBody);
      const { scenes = [], moved = [] } = body as EditCourseBody;
      const orders = [...moved, ...scenes.map(({ content }) => content)].map(({ order }) => order);
      if (new Set(orders).size < orders.length) return refusal(400, 'INVALID_REQUEST');
      this.edit(course, body as EditCourseBody);
      return Response.json({ seq: course.seq });
    }
    const receipt = { resource: { type: 'course', id: courseId, seq: course.seq } };
    const answer = () => Response.json(receipt);
    this.answers.set(key, answer);
    return answer();
  }

  private edit(course: FakeCourse, body: EditCourseBody): void {
    const { scenes = [], moved = [], removed = [] } = body;
    course.seq += 1;
    const { seq, pages } = course;
    /** Pages this edit gives a place. */
    const placed = new Set<string>();
    for (const id of removed) pages.delete(id);
    for (const { id, order } of moved) {
      const page = pages.get(id);
      if (!page) continue;
      pages.set(id, { scene: { ...page.scene, order } as Scene, seq });
      placed.add(id);
    }
    for (const { id, content, changed } of scenes) {
      const stored = pages.get(id)?.scene;
      const names = [...(changed ?? Object.keys(content)), 'updatedAt'];
      const fields = Object.fromEntries(names.map((name) => [name, content[name] ?? null]));
      const scene = stored ? patch(stored, fields) : (content as unknown as Scene);
      pages.set(id, { scene, seq });
      if (!stored || names.includes('order')) placed.add(id);
    }
    // A page the edit gives no place goes last when another took the one it had.
    const taken = new Set([...placed].map((id) => pages.get(id)!.scene.order));
    let last = Math.max(...[...pages.values()].map(({ scene }) => scene.order));
    for (const [id, page] of [...pages].sort(([, x], [, y]) => x.scene.order - y.scene.order)) {
      if (placed.has(id) || !taken.has(page.scene.order)) continue;
      last += 1;
      pages.set(id, { scene: { ...page.scene, order: last } as Scene, seq });
    }
    course.stage = patch(course.stage, body.stage);
    if (body.outline) course.outline = patch(course.outline ?? {}, body.outline);
  }
}

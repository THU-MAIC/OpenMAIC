/**
 * The web routes in front of a real Runtime on PostgreSQL: who the Runtime
 * takes a browser for, what a host's hook sees, and what the headless
 * `/api/generate-classroom` answers in its own envelope.
 */
import { createHmac } from 'node:crypto';

import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { readFrames, type NotificationFrame } from '@/runtime/contract/generated/sdk';
import { createCourseLibraryClient } from '@/lib/course-library-client';
import { claimOwner } from '@/lib/persistence/owner-claims';
import {
  configureGenerationRunHooks,
  type GenerationStartContext,
} from '@/lib/server/generation-run-hooks';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import { configureOwnerAuthentication } from '@/lib/server/identity';
import { resetOwnerAuthenticationForTests } from '@/lib/server/identity/registry';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';

import {
  bootKernel,
  drive,
  MODEL_CONFIG,
  SERVICE_KEY,
  type Kernel,
} from '../../kernel/server/_kernel';

const ACCESS_CODE = 'demo-code-that-is-long-enough';

/** A browser with cookies of its own. */
const browser = () => ({ cookie: `anonymous_id=${crypto.randomUUID()}` });
const ownerOf = ({ cookie }: { cookie: string }) => `anon:${cookie.split('=')[1]}`;

describe.skipIf(!process.env.PG_CONTRACT_URL)('the web routes over the Runtime', () => {
  let kernel: Kernel;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_runtime_forward_test');
  });
  beforeEach(() => {
    vi.stubEnv('OPENMAIC_MAX_ACTIVE_RUNS_PER_OWNER', '50');
    vi.stubEnv('OWNER_SINGLE_USER', undefined);
    vi.stubEnv('OPENMAIC_RUNTIME_URL', kernel.connection.url);
    vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', SERVICE_KEY);
    setDeploymentConfigForTests(MODEL_CONFIG);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetGenerationRunHooksForTests();
    resetOwnerAuthenticationForTests();
  });
  afterAll(async () => {
    setDeploymentConfigForTests();
    await kernel?.close();
  });

  type Headers = Record<string, string>;
  const request = (method: string, url: string, headers: Headers, body?: unknown) =>
    new NextRequest(`http://localhost${url}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  async function v1(method: 'GET' | 'POST', path: string, headers: Headers, body?: unknown) {
    const route = await import('@/app/api/v1/[...path]/route');
    return route[method](request(method, `/api/v1${path}`, headers, body));
  }
  let key = 0;
  async function start(headers: Headers, extra: object = {}): Promise<string> {
    const response = await v1(
      'POST',
      '/generations',
      { 'idempotency-key': `start-${(key += 1)}`, ...headers },
      { requirement: 'Teach', ...extra },
    );
    expect(response.status).toBe(202);
    return ((await response.json()) as { resource: { id: string } }).resource.id;
  }
  const waiting = async (headers: Headers, extra?: object) => {
    const id = await start(headers, extra);
    expect(await drive(id)).toBe('waiting');
    return id;
  };
  const listed = async (headers: Headers) => {
    const response = await v1('GET', '/generations', headers);
    expect(response.status).toBe(200);
    return ((await response.json()) as { generations: Array<{ id: string }> }).generations.map(
      ({ id }) => id,
    );
  };

  const newCourse = async (headers: Headers, name: string) => {
    const created = await v1(
      'POST',
      '/courses',
      { 'idempotency-key': `course-${(key += 1)}`, ...headers },
      { name },
    );
    expect(created.status).toBe(202);
    return ((await created.json()) as { resource: { id: string } }).resource.id;
  };

  it('forwards non-credential export headers and valid host refusals, while rejecting 401/5xx', async () => {
    const caller = browser();
    const courseId = await newCourse(caller, 'Tides');
    configureGenerationRunHooks({
      name: 'host',
      async authorizeExport({ headers, principal, ...asked }) {
        expect(asked).toMatchObject({ courseId, options: { format: 'course-package' } });
        expect(principal.ownerId).toBe(ownerOf(caller));
        expect(headers.has('cookie')).toBe(false);
        expect(headers.get('x-plan')).toBe('trial');
        expect(headers.has('authorization')).toBe(false);
        expect(headers.has('x-openmaic-principal')).toBe(false);
        return {
          allow: false,
          status: 402,
          code: 'NO_CREDIT',
          message: 'Top up',
          headers: { 'retry-after': '60' },
        };
      },
    });
    const response = await v1(
      'POST',
      `/courses/${courseId}/exports`,
      { ...caller, 'x-plan': 'trial', 'idempotency-key': 'export-test' },
      { format: 'course-package' },
    );
    expect(response.status).toBe(402);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(await response.json()).toEqual({ error: { code: 'NO_CREDIT', message: 'Top up' } });

    for (const status of [401, 503]) {
      resetGenerationRunHooksForTests();
      configureGenerationRunHooks({
        name: 'host',
        authorizeExport: async () => ({
          allow: false,
          status,
          code: 'NO_CREDIT',
          message: 'Top up',
        }),
      });
      const fault = await v1(
        'POST',
        `/courses/${courseId}/exports`,
        { ...caller, 'x-plan': 'trial', 'idempotency-key': `export-fault-${status}` },
        { format: 'course-package' },
      );
      expect(fault.status).toBe(500);
      expect(await fault.json()).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
    }
  });

  describe('the course library of a page', () => {
    /** The page's client, and the paths of what it sent. `lose` drops that many answers. */
    function page(headers: Headers, { lose = 0 } = {}) {
      const sent: string[] = [];
      const library = createCourseLibraryClient(async (url, init) => {
        sent.push(String(url));
        const route = await import('@/app/api/v1/[...path]/route');
        const answer = await route[init!.method as 'GET' | 'POST'](
          new Request(`http://localhost${String(url)}`, {
            ...init,
            headers: { ...(init!.headers as Headers), ...headers },
          }),
        );
        if (lose > 0) {
          lose -= 1;
          throw new TypeError('Failed to fetch');
        }
        return answer;
      });
      return { library, sent };
    }
    it('renames, files and deletes courses, and manages folders', async () => {
      const who = browser();
      const { library } = page(who);
      const id = await newCourse(who, 'Before');
      const folder = await library.createFolder(' Physics ');

      await library.renameCourse(id, 'After');
      await library.moveCourse(id, folder);
      expect(await library.listCourses()).toMatchObject([
        { id, name: 'After', folderId: folder, sceneCount: 0, owned: true },
      ]);
      await expect(library.createFolder('PHYSICS')).rejects.toMatchObject({ kind: 'duplicate' });
      await library.renameFolder(folder, 'Optics');
      expect(await library.listFolders()).toMatchObject([{ id: folder, name: 'Optics' }]);

      await library.deleteFolder(folder);
      expect(await library.listFolders()).toEqual([]);
      const [unfiled] = await library.listCourses();
      expect(unfiled).toMatchObject({ id });
      expect(unfiled).not.toHaveProperty('folderId');

      await library.deleteCourse(id);
      expect(await library.listCourses()).toEqual([]);
      // Another tab still shows it: deleting it again is no failure.
      await library.deleteCourse(id);
      await expect(library.moveCourse(id, null)).rejects.toMatchObject({ status: 404 });
    });

    it('applies a command once when its answer was lost', async () => {
      const who = browser();
      const folder = await page(who, { lose: 1 }).library.createFolder('Once');
      expect(await page(who).library.listFolders()).toMatchObject([{ id: folder, name: 'Once' }]);

      const id = await newCourse(who, 'Gone');
      const { library, sent } = page(who, { lose: 1 });
      await library.deleteCourse(id);
      // The second answer is the first one's receipt, not that it is gone.
      expect(sent).toEqual([`/api/v1/courses/${id}/delete`, `/api/v1/courses/${id}/delete`]);
    });

    it('lists a library of several pages whole, with its folders', async () => {
      const who = browser();
      const { library, sent } = page(who);
      const folder = await library.createFolder('Many');
      await kernel.pool.query(
        `INSERT INTO document_stages (id, name, created_at, updated_at, data, folder_id)
         SELECT 'paged-' || n, 'Course ' || n, 1, n / 7, '{}', CASE WHEN n % 3 = 0 THEN $1 END
           FROM generate_series(1, 1200) n`,
        [folder],
      );
      await kernel.pool.query(
        `INSERT INTO stage_meta (stage_id, owner_id)
         SELECT 'paged-' || n, $1 FROM generate_series(1, 1200) n`,
        [ownerOf(who)],
      );
      sent.length = 0;

      const courses = await library.listCourses();

      expect(sent).toHaveLength(3);
      expect(new Set(courses.map(({ id }) => id)).size).toBe(1200);
      expect(courses.filter(({ folderId }) => folderId === folder)).toHaveLength(400);
    });
  });

  describe('who a browser is', () => {
    it('is its own anonymous owner', async () => {
      const [one, two] = [browser(), browser()];
      const id = await start(one);
      expect(await listed(one)).toEqual([id]);
      expect(await listed(two)).toEqual([]);
      expect((await v1('GET', `/generations/${id}/snapshot`, two)).status).toBe(404);
      expect(await kernel.as(ownerOf(one)).getGenerationSnapshot({ id })).toMatchObject({ id });
    });

    it('is the owner of the command line in single-user mode', async () => {
      vi.stubEnv('OWNER_SINGLE_USER', 'true');
      const id = await start({});
      expect(await listed(browser())).toContain(id);
      expect((await kernel.local.listGenerations()).generations.map((run) => run.id)).toContain(id);
    });

    it('is the shared owner behind the access code', async () => {
      vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', 'team-7');
      vi.stubEnv('ACCESS_CODE', ACCESS_CODE);
      const now = String(Date.now());
      const signature = createHmac('sha256', ACCESS_CODE).update(now).digest('hex');
      const id = await start({ cookie: `openmaic_access=${now}.${signature}` });
      const { generations } = await kernel.as('team-7').listGenerations();
      expect(generations.map((run) => run.id)).toEqual([id]);
    });

    it('is the host’s account, whose credential stays with the web server', async () => {
      configureOwnerAuthentication({
        anonymousFallback: false,
        methods: [
          {
            name: 'host',
            authenticate: async (req) => {
              const credential = req.headers.get('authorization');
              if (!credential) return { status: 'not-applicable' };
              if (credential !== 'Bearer host-token') return { status: 'invalid' };
              return {
                status: 'authenticated',
                principal: {
                  ownerId: 'account-9',
                  kind: 'user',
                  roles: new Set(['host:teacher']),
                  assurance: 'verified',
                },
              };
            },
            describeStoredOwner: () => undefined,
          },
        ],
      });
      let seen: GenerationStartContext | undefined;
      configureGenerationRunHooks({
        name: 'host',
        authorizeStart: async (context) => {
          seen = context;
          return { allow: true };
        },
      });
      const id = await start({ authorization: 'Bearer host-token' });
      expect((await kernel.as('account-9').listGenerations()).generations[0]!.id).toBe(id);
      expect(seen!.principal).toMatchObject({ ownerId: 'account-9', kind: 'user' });
      expect([...seen!.principal.roles]).toEqual(['host:teacher']);
      expect(seen!.headers.get('authorization')).toBeNull();
      // Neither a missing nor a wrong credential becomes anyone else.
      expect((await v1('GET', '/generations', {})).status).toBe(401);
      expect((await v1('GET', '/generations', { authorization: 'Bearer x' })).status).toBe(401);
    });

    it('gets every change after signing in, whatever cursor it kept', async () => {
      const anonymous = browser();
      const id = await start(anonymous);
      for (let more = 0; more < 3; more += 1) await start(anonymous);
      const account = `account-${crypto.randomUUID().slice(0, 8)}`;
      await claimOwner(ownerOf(anonymous), account, { toKind: 'user' });

      vi.stubEnv('OWNER_SINGLE_USER', 'true');
      vi.stubEnv('OWNER_SINGLE_USER_ID', account);
      expect(await listed({})).toContain(id);
      // The cursor of the anonymous owner's stream, sent by a reconnecting EventSource.
      const leave = new AbortController();
      const route = await import('@/app/api/v1/[...path]/route');
      const response = await route.GET(
        new Request('http://localhost/api/v1/notifications', {
          headers: { 'last-event-id': '900' },
          signal: leave.signal,
        }),
      );
      const named: string[] = [];
      for await (const frame of readFrames<NotificationFrame>(response)) {
        if (frame.type === 'resource_changed') named.push(frame.resource.id);
        if (frame.type === 'caught_up') {
          expect(frame.from).toBe(0);
          break;
        }
      }
      leave.abort();
      expect(named).toHaveLength(4);
      expect(named).toContain(id);
    });
  });

  describe('the course library', () => {
    const command = (path: string, headers: Headers, body: object = {}) =>
      v1('POST', path, { 'idempotency-key': `course-${(key += 1)}`, ...headers }, body);
    async function created(path: string, headers: Headers, name: string): Promise<string> {
      const response = await command(path, headers, { name });
      expect(response.status).toBe(202);
      return ((await response.json()) as { resource: { id: string } }).resource.id;
    }

    it('is the browser’s own, with its pages, folders and query parameters', async () => {
      const [who, other] = [browser(), browser()];
      const [first, second] = [
        await created('/courses', who, 'One'),
        await created('/courses', who, 'Two'),
      ];
      const folderId = await created('/folders', who, 'Science');
      expect((await command(`/courses/${first}/move`, who, { folderId })).status).toBe(202);
      const page = async (query: string) =>
        (await (await v1('GET', `/courses?${query}`, who)).json()) as {
          courses: { id: string }[];
          nextCursor?: string;
        };
      const start = await page('limit=1');
      const rest = await page(`limit=1&cursor=${start.nextCursor}`);
      expect([...start.courses, ...rest.courses].map(({ id }) => id).sort()).toEqual(
        [first, second].sort(),
      );
      expect((await v1('GET', '/courses?limit=0', who)).status).toBe(400);
      const scenes = await v1('GET', `/courses/${first}/scenes?ids=a,b`, who);
      expect(await scenes.json()).toEqual({ scenes: [], remaining: [] });
      // Its link lets another browser read a course, and nothing more.
      expect((await v1('GET', `/courses/${first}/snapshot`, other)).status).toBe(200);
      const answers = [
        await command(`/courses/${first}/delete`, other),
        await command(`/folders/${folderId}/delete`, other),
      ];
      expect(answers.map(({ status }) => status)).toEqual([404, 404]);
      expect((await command(`/courses/${first}/delete`, who)).status).toBe(202);
    });

    it('is announced to the browser as it changes, without a backlog', async () => {
      const who = browser();
      const id = await created('/courses', who, 'Before');
      const leave = new AbortController();
      const route = await import('@/app/api/v1/[...path]/route');
      const stream = await route.GET(
        new Request('http://localhost/api/v1/notifications?tail=true', {
          headers: who,
          signal: leave.signal,
        }),
      );
      const named: object[] = [];
      let folderId: string | undefined;
      for await (const frame of readFrames<NotificationFrame>(stream)) {
        if (frame.type === 'caught_up') {
          expect(named).toEqual([]);
          await command(`/courses/${id}/rename`, who, { name: 'After' });
          folderId = await created('/folders', who, 'Science');
        } else if (frame.type === 'resource_changed') {
          named.push(frame.resource);
          if (named.length === 2) break;
        }
      }
      leave.abort();
      // Changes read together come in no particular order.
      expect(named).toHaveLength(2);
      expect(named).toEqual(
        expect.arrayContaining([
          { type: 'course', id },
          { type: 'folder', id: folderId },
        ]),
      );
      expect((await v1('GET', '/notifications?tail=yes', who)).status).toBe(400);
    });

    it('drops the cookie of an identity that was claimed', async () => {
      vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
      const who = browser();
      const id = await created('/courses', who, 'Mine');
      const account = `account-${crypto.randomUUID().slice(0, 8)}`;
      await claimOwner(ownerOf(who), account, { toKind: 'user' });
      for (const answer of [
        await v1('GET', '/notifications?tail=true', who),
        await command('/courses', who, { name: 'More' }),
        await command(`/courses/${id}/delete`, who),
        await command('/folders', who, { name: 'More' }),
        await command('/agents/tutor/delete', who),
        await command('/skills/usk_1/delete', who),
        await v1('GET', '/agents', who),
      ]) {
        expect(answer.status).toBe(403);
        expect(await answer.json()).toMatchObject({ error: { code: 'OWNER_RETIRED' } });
        // The renewal every other answer carries would bring it back.
        const cookies = answer.headers.getSetCookie();
        expect(cookies.length).toBeGreaterThan(0);
        for (const cookie of cookies) expect(cookie).toMatch(/^anonymous_id=;.*Max-Age=0/i);
      }
      expect((await kernel.as(account).listCourses()).courses.map((course) => course.id)).toEqual([
        id,
      ]);
    });
  });

  it('answers a claimed visitor’s generation requests like its other ones, on every route', async () => {
    const who = browser();
    const id = await waiting(who);
    const account = `account-${crypto.randomUUID().slice(0, 8)}`;
    await claimOwner(ownerOf(who), account, { toKind: 'user' });

    const keyed = { ...who, 'idempotency-key': 'after' };
    const job = { params: Promise.resolve({ jobId: id }) };
    const jobs = await import('@/app/api/generate-classroom/route');
    const oneJob = await import('@/app/api/generate-classroom/[jobId]/route');
    const answers: Record<string, () => Promise<Response>> = {
      'v1 list': () => v1('GET', '/generations', who),
      'v1 start': () => v1('POST', '/generations', keyed, { requirement: 'x' }),
      'v1 snapshot': () => v1('GET', `/generations/${id}/snapshot`, who),
      'v1 events': () => v1('GET', `/generations/${id}/events`, who),
      'v1 confirm': () =>
        v1('POST', `/generations/${id}/confirm-outline`, keyed, { outlineRevision: 1 }),
      'v1 hold': () => v1('POST', `/generations/${id}/hold-outline`, keyed),
      'v1 retry': () => v1('POST', `/generations/${id}/retry`, keyed, {}),
      'v1 cancel': () => v1('POST', `/generations/${id}/cancel`, keyed),
      'job start': () =>
        jobs.POST(request('POST', '/api/generate-classroom', who, { requirement: 'x' })),
      'job status': () => oneJob.GET(request('GET', `/api/generate-classroom/${id}`, who), job),
    };
    const seen: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const [name, call] of Object.entries(answers)) {
      const answer = await call();
      const isJson = answer.headers.get('content-type')?.includes('application/json');
      const told = isJson ? await answer.json() : (await answer.body?.cancel(), {});
      seen[name] = {
        status: answer.status,
        code: told.errorCode ?? told.error?.code,
        cookies: answer.headers.getSetCookie().map((value) => value.split(';')[0]),
      };
      expected[name] = { status: 403, code: 'OWNER_RETIRED', cookies: ['anonymous_id='] };
    }
    expect(seen).toEqual(expected);

    // The account goes on with it, on the same routes.
    vi.stubEnv('OWNER_SINGLE_USER', 'true');
    vi.stubEnv('OWNER_SINGLE_USER_ID', account);
    expect(await listed(who)).toEqual([id]);
    const again = await v1('POST', `/generations/${id}/confirm-outline`, keyed, {
      outlineRevision: 1,
    });
    expect(again.status).toBe(202);
    expect(await drive(id)).toBe('completed');
    expect((await answers['job status']!()).status).toBe(200);
  });

  it('shows the host’s hook the caller’s headers on both start routes, never the service key', async () => {
    const seen: GenerationStartContext[] = [];
    configureGenerationRunHooks({
      name: 'host',
      authorizeStart: async (context) => {
        seen.push(context);
        const headers = new Headers({ 'retry-after': '60' });
        headers.append('set-cookie', 'quota=0; Path=/');
        headers.append('set-cookie', 'seen=1; Path=/');
        return { allow: false, status: 402, code: 'QUOTA', message: 'Used up', headers };
      },
    });
    const { cookie } = browser();
    const headers = {
      cookie: `${cookie}; host_session=s-1`,
      'x-host-tenant': 'school-7',
      authorization: 'Bearer from-the-browser',
      'x-openmaic-principal': 'e30',
      'idempotency-key': 'hook',
    };
    const headless = await import('@/app/api/generate-classroom/route');
    const answers = [
      await v1('POST', '/generations', headers, { requirement: 'x' }),
      await headless.POST(
        request('POST', '/api/generate-classroom', headers, { requirement: 'x' }),
      ),
    ];
    expect(await answers[0]!.json()).toEqual({ error: { code: 'QUOTA', message: 'Used up' } });
    expect(await answers[1]!.json()).toEqual({
      success: false,
      errorCode: 'QUOTA',
      error: 'Used up',
    });
    for (const answer of answers) {
      expect(answer.status).toBe(402);
      expect(answer.headers.get('retry-after')).toBe('60');
      expect(answer.headers.getSetCookie()).toEqual(
        expect.arrayContaining(['quota=0; Path=/', 'seen=1; Path=/']),
      );
      expect(answer.headers.getSetCookie().join()).toContain(cookie);
    }
    expect(seen).toHaveLength(2);
    for (const { headers: shown, ownerId, origin } of seen) {
      expect({ ownerId, origin }).toEqual({
        ownerId: ownerOf({ cookie }),
        origin: 'generation-runs',
      });
      expect(shown.has('cookie')).toBe(false);
      expect(shown.get('x-host-tenant')).toBe('school-7');
      expect(shown.has('authorization')).toBe(false);
      expect(shown.has('x-openmaic-principal')).toBe(false);
      expect(JSON.stringify([...shown])).not.toContain(SERVICE_KEY);
    }
  });

  it('treats a 401 or 5xx from authorizeStart as a host fault on start and confirmation', async () => {
    let signedIn = true;
    configureGenerationRunHooks({
      name: 'host',
      authorizeStart: async () =>
        signedIn
          ? { allow: true }
          : {
              allow: false,
              status: 401,
              code: 'SIGN_IN_AGAIN',
              message: 'Your session ended',
            },
    });
    const who = browser();
    const id = await waiting(who);
    signedIn = false;
    const headers = { ...who, 'idempotency-key': 'signed-out' };
    for (const [path, body] of [
      ['/generations', { requirement: 'x' }],
      [`/generations/${id}/confirm-outline`, { outlineRevision: 1 }],
    ] as const) {
      const answer = await v1('POST', path, headers, body);
      expect(answer.status).toBe(500);
      expect(await answer.json()).toMatchObject({ error: { code: 'START_CHECK_FAILED' } });
    }
    const { POST } = await import('@/app/api/generate-classroom/route');
    const headless = await POST(
      request('POST', '/api/generate-classroom', who, { requirement: 'x' }),
    );
    expect(headless.status).toBe(500);
    expect(await headless.json()).toMatchObject({
      success: false,
      errorCode: 'START_CHECK_FAILED',
    });
  });

  it('refuses a key the same owner used on another generation', async () => {
    const who = browser();
    const [one, two] = [await waiting(who), await waiting(who)];
    const confirm = (id: string) =>
      v1(
        'POST',
        `/generations/${id}/confirm-outline`,
        { ...who, 'idempotency-key': 'k' },
        { outlineRevision: 1 },
      );
    expect((await confirm(one)).status).toBe(202);
    const reused = await confirm(two);
    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REUSED' } });
  });

  describe('the headless classroom API', () => {
    async function submit(headers: Headers, body: unknown = { requirement: 'Teach' }) {
      const { POST } = await import('@/app/api/generate-classroom/route');
      return POST(request('POST', '/api/generate-classroom', headers, body));
    }
    async function poll(headers: Headers, jobId: string) {
      const { GET } = await import('@/app/api/generate-classroom/[jobId]/route');
      return GET(request('GET', `/api/generate-classroom/${jobId}`, headers), {
        params: Promise.resolve({ jobId }),
      });
    }

    it('starts a generation of the browser’s owner with every request, whatever key it sends', async () => {
      const [who, other] = [browser(), browser()];
      const headers = { ...who, 'idempotency-key': 'same' };
      const jobs = [await submit(headers), await submit(headers)];
      expect(jobs.map(({ status }) => status)).toEqual([202, 202]);
      const ids = await Promise.all(jobs.map(async (job) => (await job.json()).jobId as string));
      expect(new Set(ids).size).toBe(2);
      expect((await listed(who)).sort()).toEqual(ids.sort());
      expect((await poll(who, ids[0]!)).status).toBe(200);
      expect((await poll(other, ids[0]!)).status).toBe(404);
    });

    it('answers 503 in its own envelope while the Runtime is away', async () => {
      const who = browser();
      const { jobId } = await (await submit(who)).json();
      vi.stubEnv('OPENMAIC_RUNTIME_URL', 'http://127.0.0.1:9');
      for (const response of [await submit(who), await poll(who, jobId)]) {
        expect(response.status).toBe(503);
        expect(response.headers.get('retry-after')).toBe('5');
        expect(response.headers.getSetCookie().join()).toContain(who.cookie);
        expect(await response.json()).toMatchObject({
          success: false,
          errorCode: 'RUNTIME_UNAVAILABLE',
        });
      }
      vi.stubEnv('OPENMAIC_RUNTIME_URL', kernel.connection.url);
      expect(await listed(who)).toEqual([jobId]);
      expect((await poll(who, jobId)).status).toBe(200);
    });
  });
});

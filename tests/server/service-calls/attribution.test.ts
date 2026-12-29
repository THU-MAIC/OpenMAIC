/** Whom a call is for, from the page's request, the Runtime and the background; and its refusal. */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as parse } from '@/app/api/parse-pdf/route';
import { POST as openTask } from '@/app/api/pbl/v2/open-task/route';
import {
  classifyHostFailure,
  runGenerationExecution,
} from '@/lib/server/generation-run-hooks/runtime';
import { resetGenerationRunHooksForTests } from '@/lib/server/generation-run-hooks/registry';
import { setDeploymentConfigForTests } from '@/lib/server/model-config/runtime';
import { providerFetch } from '@/lib/server/provider-fetch';
import { resetServiceCallsForTests } from '@/lib/server/service-calls/registry';
import { runServiceCall, withServiceCaller } from '@/lib/server/service-calls/scope';
import { COURSE_HEADER, courseHeader } from '@/lib/service-course';
import { json } from '@/runtime/server/handler';
import { listen } from '@/runtime/server/http';

import { REFUSAL, registerHost } from './_service';

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    headers,
    body: body instanceof FormData ? body : JSON.stringify(body),
  });
const paper = (headers?: Record<string, string>) => {
  const form = new FormData();
  form.append('pdf', new File(['%PDF-1.4'], 'paper.pdf'), 'paper.pdf');
  return post('/api/parse-pdf', form, headers);
};

beforeEach(() => {
  resetServiceCallsForTests();
  resetGenerationRunHooksForTests();
  setDeploymentConfigForTests({
    layer: {
      source: 'deployment',
      config: {
        providers: {
          llm: { preset: 'openrouter', apiKey: 'server-key', models: ['test-model'] },
          paper: { preset: 'mineru-cloud', apiKey: 'server-key' },
        },
        slots: { default: 'llm:test-model', classroom: 'llm:test-model', document: 'paper' },
      },
    },
  } as never);
});
afterEach(() => {
  resetServiceCallsForTests();
  resetGenerationRunHooksForTests();
  vi.restoreAllMocks();
});

describe('a request of a page', () => {
  it('calls the service for its owner, who keeps the identity minted for it', async () => {
    const calls = registerHost(async () => REFUSAL);
    const response = await parse(paper());
    expect(calls).toEqual([
      expect.objectContaining({
        kind: 'document',
        purpose: 'document-parsing',
        ownerId: expect.any(String),
      }),
    ]);
    expect(calls[0].ownerId).toBeTruthy();
    expect(response.headers.get('set-cookie')).toBeTruthy();
  });

  it('names the course the page shows, with its headers but not its credentials', async () => {
    const calls = registerHost(async () => REFUSAL);
    await parse(paper({ ...courseHeader('course/1 ü'), 'x-tenant': 'north', cookie: 'a=b' }));
    await parse(paper({ [COURSE_HEADER]: '%' }));
    expect(calls[0].courseId).toBe('course/1 ü');
    expect(calls[0].headers?.get('x-tenant')).toBe('north');
    expect(calls[0].headers?.has('cookie')).toBe(false);
    expect(calls[1]).not.toHaveProperty('courseId');
  });

  it('is answered with the refusal of the host', async () => {
    registerHost(async () => REFUSAL);
    const response = await parse(paper());
    expect(response.status).toBe(402);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(await response.json()).toMatchObject({
      success: false,
      errorCode: 'QUOTA_USED_UP',
      error: 'Your quota is used up',
    });
  });

  it('ends a stream with the code of the host', async () => {
    registerHost(async () => REFUSAL);
    const response = await openTask(
      post('/api/pbl/v2/open-task', {
        phase: 'greeting',
        project: {
          id: 'project-1',
          title: 'Tides',
          status: 'active',
          language: 'en-US',
          languageDirective: 'English',
          roles: [],
          milestones: [
            {
              id: 'ms-1',
              title: 'Milestone 1',
              status: 'active',
              order: 0,
              documents: [],
              microtasks: [
                {
                  id: 'mt-1',
                  title: 'Task 1',
                  status: 'in_progress',
                  assignee: 'user',
                  hints: [],
                  order: 0,
                },
              ],
            },
          ],
          threads: [],
          messages: [],
          engagementEvents: [],
          submissions: [],
          evaluations: [],
        },
      }),
    );
    expect(await response.text()).toContain('"code":"QUOTA_USED_UP"');
  });
});

describe('the background', () => {
  it('groups model requests by study attempt without sharing their call IDs or leaking the step', async () => {
    const calls = registerHost(async () => new Response('{}'));
    const pbl = { studyId: 'study-1', stepId: 'eval-final', attemptId: '7' };
    const caller = { ownerId: 'learner', courseId: 'course-1' };
    const request = () => providerFetch('https://service.test/model', { method: 'POST' });
    const model = { kind: 'llm', purpose: 'evaluation' } as const;
    await withServiceCaller({ ...caller, pbl }, () =>
      runServiceCall(model, async () => {
        await request();
        await request();
      }),
    );
    await withServiceCaller(caller, () => runServiceCall(model, request));
    expect(calls.map((call) => call.pbl)).toEqual([pbl, pbl, undefined]);
    expect(calls[0].callId).not.toBe(calls[1].callId);
  });

  const call = () =>
    runServiceCall({ kind: 'tts', purpose: 'speech' }, () =>
      providerFetch('https://service.test/speech', { method: 'POST', body: '{}' }),
    );

  it.each([
    [
      { kind: 'generation-run', runId: 'run-1', stageId: 'course-1' },
      { runId: 'run-1', courseId: 'course-1' },
    ],
    [{ kind: 'material-extraction', materialId: 'material-1' }, { materialId: 'material-1' }],
    [
      { kind: 'agent-session', sessionId: 'session-1', stageId: 'course-1' },
      { sessionId: 'session-1', courseId: 'course-1' },
    ],
    [{ kind: 'session-title', sessionId: 'session-1' }, { sessionId: 'session-1' }],
  ])('names the work and its current owner: %j', async (context, told) => {
    const calls = registerHost(async () => REFUSAL);
    const work = runGenerationExecution(
      { ...context, ownerId: 'visitor', currentOwnerId: 'account' } as never,
      call,
    );
    const error = await work.catch((caught: unknown) => caught);
    const [{ callId, ...rest }] = calls;
    expect(callId).toBeTruthy();
    expect(rest).toEqual({
      ...told,
      ownerId: 'account',
      kind: 'tts',
      purpose: 'speech',
      followUp: false,
    });
    expect(classifyHostFailure(error)).toEqual({
      errorCode: 'QUOTA_USED_UP',
      retryable: false,
      statusCode: 402,
    });
  });

  it('is served by the Runtime for its caller, who gets the refusal', async () => {
    const calls = registerHost(async () => REFUSAL);
    const listener = await listen(
      {
        authenticator: {
          localToken: 'token',
          localOwner: () => ({
            ownerId: 'local',
            kind: 'user',
            roles: new Set(),
            assurance: 'verified',
          }),
        },
        handlers: {
          getCapabilities: async () => {
            await call();
            return json(200, {} as never);
          },
        },
      } as never,
      '127.0.0.1',
      0,
    );
    try {
      const response = await fetch(`http://127.0.0.1:${listener.address.port}/v1/capabilities`, {
        headers: { authorization: 'Bearer token' },
      });
      expect(response.status).toBe(402);
      expect(response.headers.get('retry-after')).toBe('60');
      expect(await response.json()).toEqual({
        error: { code: 'QUOTA_USED_UP', message: 'Your quota is used up' },
      });
      expect(calls[0].ownerId).toBe('local');
    } finally {
      await listener.close();
    }
  });
});

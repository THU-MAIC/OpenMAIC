import i18n from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  commandFailureText,
  createSessionClient,
  isQuestionClosed,
  isUnknownSkill,
} from '@/lib/workbench/session-client';

const receipt = (extra: object = {}) => ({
  idempotencyKey: 'key',
  duplicate: false,
  resource: { type: 'session', id: 's1' },
  seq: 7,
  ...extra,
});

const session = (id: string, extra: object = {}) => ({
  id,
  title: null,
  prompt: `about ${id}`,
  status: 'succeeded',
  awaitingAnswer: false,
  courseId: 'c1',
  existingCourse: false,
  createdAt: 1,
  activityAt: 2,
  seq: 1,
  ...extra,
});

type Answer = () => Response | Promise<Response>;
const lost: Answer = () => Promise.reject(new TypeError('Failed to fetch'));
const accepted: Answer = () => Response.json(receipt(), { status: 202 });
const refused =
  (status: number, code: string): Answer =>
  () =>
    Response.json({ error: { code, message: `refused: ${code}` } }, { status });

/** A client whose requests get `answers`, one after the other. */
function clientAnswering(...answers: Answer[]) {
  const sent: { method: string; url: string; key: string | null; body: unknown }[] = [];
  const client = createSessionClient(async (url, init) => {
    sent.push({
      method: init!.method!,
      url: String(url),
      key: new Headers(init!.headers).get('idempotency-key'),
      body: init!.body === undefined ? undefined : JSON.parse(String(init!.body)),
    });
    const answer = answers.shift();
    if (!answer) throw new Error(`Unexpected request: ${init!.method} ${String(url)}`);
    return answer();
  });
  return { client, sent };
}

/** Run `call` to its end, over the pause before a command is sent again. */
async function settle<T>(call: Promise<T>): Promise<PromiseSettledResult<T>> {
  const settled = Promise.allSettled([call]);
  await vi.advanceTimersByTimeAsync(1_000);
  return (await settled)[0]!;
}

const language = i18n.language;
beforeEach(() => {
  vi.useFakeTimers();
  i18n.language = 'xx-YY';
});
afterEach(() => {
  vi.useRealTimers();
  i18n.language = language;
});

describe('the list', () => {
  it('reads every page, the last active first, and each conversation once', async () => {
    const { client, sent } = clientAnswering(
      () =>
        Response.json({
          sessions: [session('a', { activityAt: 9 }), session('b', { activityAt: 5 })],
          nextCursor: 'after b',
        }),
      () =>
        Response.json({
          sessions: [
            session('b', { activityAt: 5 }),
            session('c', { activityAt: 6, awaitingAnswer: true, title: 'C', existingCourse: true }),
          ],
        }),
    );

    const rows = await client.listSessions();

    expect(rows.map(({ id }) => id)).toEqual(['a', 'c', 'b']);
    expect(rows[1]).toEqual({
      id: 'c',
      stageId: 'c1',
      prompt: 'about c',
      title: 'C',
      status: 'succeeded',
      existingCourse: true,
      awaitingAnswer: true,
      createdAt: 1,
      updatedAt: 6,
    });
    expect(rows[0]).not.toHaveProperty('awaitingAnswer');
    expect(sent.map(({ url }) => url)).toEqual([
      '/api/v1/sessions?limit=200',
      '/api/v1/sessions?limit=200&cursor=after+b',
    ]);
  });

  it('fails as a whole when a page fails, and gives up on one that does not come', async () => {
    const { client } = clientAnswering(
      () => Response.json({ sessions: [session('a')], nextCursor: 'x' }),
      refused(503, 'RUNTIME_UNAVAILABLE'),
    );
    await expect(client.listSessions()).rejects.toMatchObject({ status: 503 });

    const silent = createSessionClient(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
        }),
    );
    const listed = Promise.allSettled([silent.listSessions()]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await listed)[0]!.status).toBe('rejected');
  });
});

describe('messages', () => {
  const elementRef = {
    kind: 'slide-element' as const,
    stageId: 'c1',
    sceneId: 'p1',
    elementId: 'e1',
    elementType: 'text',
    label: 'Title',
  };
  const courseRef = { kind: 'course' as const, stageId: 'c2', title: 'Tides' };
  const material = { materialId: 'mat_1', name: 'a.pdf', bytes: 5 };

  it('names what a message carries, and nothing it does not', async () => {
    i18n.language = 'zh-CN';
    const { client, sent } = clientAnswering(accepted, accepted, accepted, accepted);

    expect(
      await client.createSession({
        text: 'Shorter',
        skill: 'review',
        courseId: 'c1',
        materials: [material],
        courseRefs: [courseRef],
        elementRefs: [elementRef],
      }),
    ).toBe('s1');
    await client.createSession({ text: 'Tides', materials: [], courseRefs: [] });
    await client.sendMessage('s1', { text: 'More', materials: [material] });
    i18n.language = 'xx-YY';
    await client.sendMessage('s1', { text: 'And more', elementRefs: [], courseRefs: [courseRef] });

    expect(sent.map(({ url, body }) => [url, body])).toEqual([
      [
        '/api/v1/sessions',
        {
          text: 'Shorter',
          skill: 'review',
          courseId: 'c1',
          materialIds: ['mat_1'],
          courseRefs: [courseRef],
          elementRefs: [elementRef],
          locale: 'zh-CN',
        },
      ],
      ['/api/v1/sessions', { text: 'Tides', locale: 'zh-CN' }],
      ['/api/v1/sessions/s1/send', { text: 'More', materialIds: ['mat_1'], locale: 'zh-CN' }],
      ['/api/v1/sessions/s1/send', { text: 'And more', courseRefs: [courseRef] }],
    ]);
  });

  it('answers a question with the picks and the written part', async () => {
    const { client, sent } = clientAnswering(accepted, accepted);
    await client.answerQuestion('s1', { questionSeq: 4, source: 'option', optionIds: ['a'] });
    await client.answerQuestion('s1', {
      questionSeq: 4,
      source: 'free_text',
      optionIds: ['a'],
      written: 'and mine',
    });
    expect(sent.map(({ url, body }) => [url, body])).toEqual([
      ['/api/v1/sessions/s1/answer', { questionSeq: 4, source: 'option', optionIds: ['a'] }],
      [
        '/api/v1/sessions/s1/answer',
        { questionSeq: 4, source: 'free_text', optionIds: ['a'], text: 'and mine' },
      ],
    ]);
  });

  it('tells a closed question and an unknown skill from other refusals', async () => {
    const { client } = clientAnswering(
      refused(409, 'QUESTION_CLOSED'),
      refused(400, 'UNKNOWN_SKILL'),
    );
    const closed = await settle(client.answerQuestion('s1', { questionSeq: 4, source: 'option' }));
    const unknown = await settle(client.createSession({ text: 'x', skill: 'nope' }));
    const reasons = [closed, unknown].map((r) => (r as PromiseRejectedResult).reason);
    expect(reasons.map(isQuestionClosed)).toEqual([true, false]);
    expect(reasons.map(isUnknownSkill)).toEqual([false, true]);
  });

  it('says why a message was refused by the code, never by the text of the server', async () => {
    const { client } = clientAnswering(
      refused(429, 'RATE_LIMITED'),
      refused(402, 'HOST_NO_CREDIT'),
    );
    const sentences: Record<string, string> = { 'errors.RATE_LIMITED': 'Too many requests' };
    const t = (key: string, options?: Record<string, unknown>) =>
      sentences[key] ?? String(options?.defaultValue ?? key);
    const told = () =>
      client
        .sendMessage('s1', { text: 'Go on' })
        .catch((error) => commandFailureText(error, t, 'workbench.chat.sendFailed'));
    expect(await told()).toBe('Too many requests');
    expect(await told()).toBe('workbench.chat.sendFailed');
  });

  describe('sent again', () => {
    it('keeps its key while no answer came, by itself and when the user sends it again', async () => {
      const { client, sent } = clientAnswering(lost, lost, accepted, accepted);

      expect((await settle(client.sendMessage('s1', { text: 'Go on' }))).status).toBe('rejected');
      expect((await settle(client.sendMessage('s1', { text: 'Go on' }))).status).toBe('fulfilled');
      expect(new Set(sent.map(({ key }) => key)).size).toBe(1);

      // Answered: saying the same once more is another message.
      await client.sendMessage('s1', { text: 'Go on' });
      expect(sent[3]!.key).not.toBe(sent[0]!.key);
    });

    it('starts one conversation however often the first message is sent again', async () => {
      const { client, sent } = clientAnswering(lost, lost, lost, lost, accepted);
      await settle(client.createSession({ text: 'Tides' }));
      await settle(client.createSession({ text: 'Tides' }));
      await settle(client.createSession({ text: 'Tides' }));
      expect(new Set(sent.map(({ key }) => key)).size).toBe(1);
    });

    it.each<[string, (client: ReturnType<typeof createSessionClient>) => Promise<unknown>]>([
      ['another message', (client) => client.sendMessage('s1', { text: 'Stop that' })],
      ['a long time', () => vi.advanceTimersByTimeAsync(5 * 60_000)],
    ])('is a new message after %s', async (_label, meanwhile) => {
      const { client, sent } = clientAnswering(lost, lost, accepted, accepted);
      await settle(client.sendMessage('s1', { text: 'Go on' }));
      await meanwhile(client);
      await client.sendMessage('s1', { text: 'Go on' });
      expect(sent.at(-1)!.key).not.toBe(sent[0]!.key);
    });

    it('is a new message after a refusal, and in another conversation', async () => {
      const { client, sent } = clientAnswering(
        refused(503, 'OWNER_BUSY'),
        lost,
        lost,
        accepted,
        accepted,
      );
      await settle(client.sendMessage('s1', { text: 'Go on' }));
      await settle(client.sendMessage('s1', { text: 'Go on' }));
      await client.sendMessage('s2', { text: 'Go on' });
      await client.sendMessage('s1', { text: 'Go on' });
      const [first, second, , other, again] = sent.map(({ key }) => key);
      expect(second).not.toBe(first);
      expect(other).not.toBe(second);
      expect(again).toBe(second);
    });
  });
});

describe('stopping', () => {
  it('answers how a conversation ended that has nothing to stop', async () => {
    const { client, sent } = clientAnswering(accepted, refused(409, 'SESSION_NOT_ACTIVE'), () =>
      Response.json(session('s1', { status: 'failed', cancelRequested: false, queueWait: false })),
    );
    expect(await client.cancelSession('s1')).toBeNull();
    expect(await client.cancelSession('s1')).toBe('failed');
    expect(sent.map(({ url }) => url)).toEqual([
      '/api/v1/sessions/s1/cancel',
      '/api/v1/sessions/s1/cancel',
      '/api/v1/sessions/s1/snapshot',
    ]);
  });

  it('fails when nothing was asked to stop', async () => {
    const { client } = clientAnswering(
      refused(404, 'NOT_FOUND'),
      refused(409, 'SESSION_NOT_ACTIVE'),
      () => Response.json(session('s1', { status: 'queued' })),
    );
    await expect(client.cancelSession('s1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(client.cancelSession('s1')).rejects.toMatchObject({ code: 'SESSION_NOT_ACTIVE' });
  });
});

it('says whether a message waits for a worker', async () => {
  const { client, sent } = clientAnswering(
    () => Response.json(session('s1', { status: 'queued', queueWait: true })),
    refused(404, 'NOT_FOUND'),
  );
  expect(await client.isWaitingForWorker('s1')).toBe(true);
  await expect(client.isWaitingForWorker('s1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(sent[0]?.url).toBe('/api/v1/sessions/s1/snapshot');
});

it('renames, clears a name, and takes a conversation that is gone for deleted', async () => {
  const { client, sent } = clientAnswering(
    accepted,
    accepted,
    refused(404, 'NOT_FOUND'),
    refused(403, 'OWNER_RETIRED'),
  );
  await client.renameSession('s1', 'Tides');
  await client.renameSession('s1', null);
  await client.deleteSession('s1');
  await expect(client.deleteSession('s1')).rejects.toMatchObject({ code: 'OWNER_RETIRED' });
  expect(sent.map(({ url, body }) => [url, body])).toEqual([
    ['/api/v1/sessions/s1/rename', { title: 'Tides' }],
    ['/api/v1/sessions/s1/rename', { title: null }],
    ['/api/v1/sessions/s1/delete', {}],
    ['/api/v1/sessions/s1/delete', {}],
  ]);
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeChat } from '@/components/chat/native-runtime/session';
import {
  createRuntimeClient,
  type ClassroomChatSnapshot as Snapshot,
  type ClassroomChatStreamFrame as Frame,
  type ClassroomChatAction as Action,
  type ClassroomChatFragment as Fragment,
} from '@/runtime/contract/generated/sdk';

const selection = { sceneId: 'scene', agents: [{ source: 'builtin' as const, id: 'a' }] };
const question = { kind: 'question' as const, question: 'Why?', selection };
const first = { seq: 2, event: 0 };
const edit: Action = { kind: 'whiteboard_edit', seq: 2, event: 1 };
const base: Action = { kind: 'whiteboard_base', ...first };
const wait = {
  kind: 'wait' as const,
  seq: 3,
  event: 0,
  fromAgentId: 'b',
  options: ['More', 'Done'],
  teachingAgentFailedOrEmpty: false,
};
const shown = { mediaReady: true, painted: true, clearing: false };
const fragment = (text: string, event = 0, agentId = 'a', messageId = agentId): Fragment => ({
  text,
  event,
  seq: 2,
  agentId,
  messageId,
});
const snapshot = (patch: Partial<Extract<Snapshot, { kind: 'question' }>> = {}): Snapshot => ({
  id: 'chat',
  courseId: 'course',
  kind: 'question',
  question: 'Why?',
  seq: 3,
  turnSeq: 1,
  controlSeq: 1,
  status: 'generated',
  fragments: [],
  position: null,
  ...patch,
});
const stream = (...events: Frame[]) =>
  new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
const refuse = (status: number, code: string, reason?: string) =>
  Response.json({ error: { code, reason, message: 'technical' } }, { status });
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function fixture(initial: Snapshot = snapshot()) {
  let current = initial;
  let visible = true;
  const calls: { path: string; key: string | null; body: Record<string, unknown> }[] = [];
  const respond =
    vi.fn<
      (
        path: string,
        body: Record<string, unknown>,
        key: string | null,
      ) => Response | Promise<Response> | undefined
    >();
  function receipt(key: string | null, seq: number, duplicate = false) {
    return Response.json(
      { idempotencyKey: key, resource: { id: 'chat', type: 'classroom_chat' }, seq, duplicate },
      { status: 202 },
    );
  }
  const client = createRuntimeClient({
    baseUrl: 'https://test',
    fetch: async (url, init) => {
      const path = String(url).split('/v1/classroom-chats')[1];
      const body = JSON.parse(String(init?.body ?? '{}'));
      const key = new Headers(init?.headers).get('Idempotency-Key');
      calls.push({ path, key, body });
      const response = await respond(path, body, key);
      if (response) return response;
      if (path === '/chat/snapshot') return Response.json(current);
      if (path === '' && key) return receipt(key, 1);
      if (path.startsWith('/chat/whiteboard/frames/')) {
        const isBase = path.endsWith('/2');
        return Response.json({
          kind: isBase ? 'base' : 'publication',
          whiteboard: isBase ? null : { elements: [] },
          digest: 'sha256:' + 'a'.repeat(64),
        });
      }
      if (path === '/chat/resume' || path === '/chat/stop') {
        const next = current.seq + 1;
        current = {
          ...current,
          seq: next,
          controlSeq: next,
          ...(path.endsWith('stop') ? { status: 'stopped' as const, outcome: undefined } : {}),
        };
        return receipt(key, next);
      }
      if (path === '/chat/progress' || path === '/chat/whiteboard/publications')
        return receipt(key, current.seq + 1);
      return refuse(400, 'UNEXPECTED');
    },
  });
  const speech = {
    handleSegmentSealed: vi.fn(),
    shouldHold: vi.fn(() => ({ holding: false, segmentDone: 0 })),
    pause: vi.fn(),
    resume: vi.fn(),
    cleanup: vi.fn(),
    retryNarration: vi.fn(),
  };
  const onBoardRelease = vi.fn();
  const onOutcome = vi.fn(),
    onSoftClose = vi.fn(),
    spotlight = vi.fn();
  const chat = new NativeChat(client, 'course', 'owner');
  chat.bind({
    speech,
    onBoardRelease,
    visible: () => visible,
    spotlight,
    hasTarget: (scene, element) => scene === 'scene' && element === 'e',
    onOutcome,
    onSoftClose,
  });
  sessions.push(chat);
  return {
    chat,
    onBoardRelease,
    calls,
    respond,
    receipt,
    view: chat.getSnapshot,
    speech,
    onOutcome,
    onSoftClose,
    spotlight,
    hide: (hidden: boolean) => {
      visible = !hidden;
    },
    set: (value: Snapshot) => {
      current = value;
    },
    posts: () => calls.filter((c) => c.key),
    paths: () => calls.map((c) => c.path),
  };
}
const sessions: NativeChat[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const chat of sessions.splice(0)) chat.dispose();
  vi.useRealTimers();
});

describe('isolated Native SDK playback', () => {
  it('stays idle until asked, starts a discussion without uploading a learner question or history', async () => {
    const f = fixture();
    await tick(30000);
    expect(f.calls).toEqual([]);
    await f.chat.start({
      kind: 'discussion',
      selection: { ...selection, discussionActionId: 'd' },
    });
    expect(f.posts()[0].body).toEqual({
      kind: 'discussion',
      courseId: 'course',
      selection: { ...selection, discussionActionId: 'd' },
      controllerToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    const count = f.calls.length;
    await tick(30000);
    expect(f.calls).toHaveLength(count);
  });

  it('seals speakers and messages in order, holds failed speech, and never checkpoints half an emoji', async () => {
    const f = fixture(
      snapshot({
        fragments: [
          fragment('A'),
          fragment('🍎', 1),
          fragment('B', 2, 'b'),
          fragment('C', 3, 'b', 'next'),
        ],
        outcome: wait,
      }),
    );
    const captions: string[] = [];
    f.chat.subscribe(() => {
      const c = f.view().caption;
      if (c) captions.push(c.agentId + c.text);
    });
    await f.chat.start(question);
    await tick(90);
    expect(f.view().position).toEqual({ ...first, offset: 1 });
    f.chat.audioBlocked(true);
    f.chat.pause(true);
    f.chat.audioBlocked(false);
    await tick(500);
    expect(f.view().caption?.text).toBe('A');
    expect(f.speech.handleSegmentSealed).toHaveBeenCalledTimes(1);
    f.chat.pause(false);
    await tick(1000);
    expect(f.speech.handleSegmentSealed.mock.calls.map((c) => c.slice(2))).toEqual([
      ['A🍎', 'a'],
      ['B', 'b'],
      ['C', 'b'],
    ]);
    expect(captions).toEqual(expect.arrayContaining(['aA🍎', 'bB', 'bC']));
    expect(
      f
        .posts()
        .slice(1)
        .map((c) => c.body.position),
    ).toEqual([
      { ...first, offset: 1 },
      { seq: 2, event: 3, offset: 1 },
    ]);
    expect(f.view().outcome).toEqual(wait);
    expect(f.onOutcome).toHaveBeenCalledOnce();
  });

  it.each(['prepared', 'displayed'] as const)(
    'waits for the exact frame and confirms %s at the unchanged cutoff',
    async (kind) => {
      const f = fixture(
        snapshot({ fragments: [fragment('A'), fragment('B', 2)], actions: [edit], outcome: wait }),
      );
      if (kind === 'prepared') f.chat.setPanel(false);
      await f.chat.start(question);
      await tick(500);
      expect(f.paths()).toEqual([
        '',
        '/chat/snapshot',
        '/chat/progress',
        '/chat/whiteboard/publications',
        '/chat/whiteboard/frames/4',
      ]);
      expect(f.posts()[2].body.source).toEqual({ seq: 2, event: 1 });
      const frame = f.view().board!;
      expect(frame.frameSeq).toBe(4);
      expect(f.view().panelOpen).toBe(kind === 'displayed');
      f.hide(true);
      f.chat.presented(frame, shown);
      f.hide(false);
      f.chat.presented(frame, { ...shown, mediaReady: false });
      f.chat.presented(frame, { ...shown, clearing: true });
      f.chat.presented({ ...frame }, shown);
      await tick(300);
      expect(f.posts()).toHaveLength(3);
      expect(f.view().fragments.map((c) => c.text)).toEqual(['A']);
      expect(f.onOutcome).not.toHaveBeenCalled();
      f.chat.presented(frame, { ...shown, painted: kind === 'displayed' });
      await tick(500);
      expect(f.posts()[3].body).toMatchObject({
        position: { ...first, offset: 1 },
        frame: { publicationSeq: 4, digest: frame.digest, kind },
      });
      expect(f.posts()[4].body.position).toEqual({ seq: 2, event: 2, offset: 1 });
      expect(f.view().outcome).toEqual(wait);
      expect(f.onOutcome).toHaveBeenCalledOnce();
    },
  );

  it('waits for publication and confirmation as a passive reader, even after EOF', async () => {
    const f = fixture(snapshot({ actions: [base, edit], outcome: wait }));
    await f.chat.open('chat');
    await tick();
    expect(f.view().waiting).toBe('publication');
    const published = { ...edit, publication: { publicationSeq: 4 } };
    f.set(snapshot({ seq: 4, actions: [base, published], outcome: wait }));
    await f.chat.refresh();
    await tick();
    f.chat.presented(f.view().board!, shown);
    expect(f.view().waiting).toBe('confirmation');
    const before = f.calls.length;
    await tick(30000);
    expect(f.calls.length).toBe(before);
    f.set(
      snapshot({
        seq: 5,
        actions: [base, { ...edit, publication: { publicationSeq: 4, confirmation: 'prepared' } }],
        outcome: wait,
      }),
    );
    await f.chat.refresh();
    await tick();
    f.chat.presented(f.view().board!, shown);
    expect(f.view().outcome).toEqual(wait);
    expect(f.posts()).toEqual([]);
  });

  it.each(['stop', 'ask'])(
    'uses the stored 25 instead of local 12 on immediate %s during takeover',
    async (operation) => {
      const text = 'abcdefghijklmnopqrstuvwxyz';
      const f = fixture(snapshot({ fragments: [fragment(text)] }));
      await f.chat.open('chat');
      await tick(390);
      expect(f.view().position?.offset).toBe(12);
      const position = { ...first, offset: 25 };
      f.set(snapshot({ fragments: [fragment(text)], position }));
      const taking = f.chat.takeControl();
      const cut = operation === 'stop' ? f.chat.stop() : f.chat.ask('Next?', selection);
      await Promise.all([taking, cut]);
      expect(f.posts().map((p) => p.path)).toEqual(['/chat/resume', '/chat/' + operation]);
      expect(f.posts()[1].body).toMatchObject({ turnSeq: 1, controlSeq: 4, position });
      if (operation === 'ask') expect(f.view().draft).toBe('Next?');
    },
  );

  it('does not let a stale takeover receipt grant control after a third page arrived', async () => {
    const f = fixture();
    await f.chat.open('chat');
    f.respond.mockImplementationOnce((_p, _b, key) => f.receipt(key, 4));
    f.set(snapshot({ seq: 5, controlSeq: 5 }));
    const taking = f.chat.takeControl();
    await Promise.all([taking, f.chat.stop()]);
    expect(f.view().controller).toBe(false);
    expect(f.posts().map((p) => p.path)).toEqual(['/chat/resume']);
  });

  it.each(['stop', 'ask'])(
    'allows %s while a publication is in flight and drops its late result',
    async (operation) => {
      const f = fixture(snapshot({ actions: [edit], outcome: wait }));
      const delivery = Promise.withResolvers<Response>();
      f.respond.mockImplementation((path) =>
        path.endsWith('publications') ? delivery.promise : undefined,
      );
      await f.chat.start(question);
      await tick();
      expect(f.posts()[1].path).toContain('publications');
      if (operation === 'ask') await f.chat.ask('New', selection);
      else await f.chat.stop();
      expect(f.posts()[2].path).toBe('/chat/' + operation);
      delivery.resolve(f.receipt(f.posts()[1].key, 4));
      await tick(100);
      expect(f.posts()).toHaveLength(3);
      expect(f.view().outcome).toBeUndefined();
    },
  );

  it.each(['board_base_changed', 'stale_control', undefined])(
    'separates publication conflicts (%s) and never takes control implicitly',
    async (reason) => {
      const f = fixture(snapshot({ actions: [edit] }));
      f.respond.mockImplementation((path) =>
        path.endsWith('publications') ? refuse(409, 'RUN_STATE_CONFLICT', reason) : undefined,
      );
      await f.chat.start(question);
      await tick(500);
      expect(f.view().issue).toBe(reason ?? 'conflict');
      expect(f.posts()).toHaveLength(2);
      if (reason === 'stale_control') expect(f.view().controller).toBe(false);
    },
  );

  it('retries a lost start receipt only on explicit request, with identical input and key', async () => {
    const f = fixture();
    f.respond.mockImplementationOnce(() => refuse(503, 'RUNTIME_UNAVAILABLE'));
    await f.chat.start(question);
    await tick(30000);
    expect(f.view().retryable).toBe(true);
    expect(f.posts()).toHaveLength(1);
    await f.chat.retry();
    expect(f.posts()[1]).toEqual(f.posts()[0]);
    expect(f.view().controller).toBe(true);
  });
});

describe('course save and board handoff', () => {
  it.each(['saved', 'failed', 'other page', 'leave', 'stop', 'replacement'])(
    'freezes before any course write and discards expired drafts (%s)',
    async (result) => {
      const text = 'abcdefghijklmnopqrstuvwxyz';
      const f = fixture(snapshot({ fragments: [fragment(text)] }));
      await f.chat.start(question);
      await tick(390);
      const save = Promise.withResolvers<boolean>();
      const pending = f.chat.ask('Draft', selection, () => save.promise);
      expect(f.view()).toMatchObject({ draft: 'Draft', paused: true, position: { offset: 12 } });
      expect(f.speech.pause).toHaveBeenCalled();
      f.chat.pause(false);
      await tick(3000);
      expect(f.view().position?.offset).toBe(12);
      expect(f.posts().filter((c) => c.path === '/chat/ask')).toHaveLength(0);
      if (result === 'other page') f.set(snapshot({ seq: 6, controlSeq: 6 }));
      if (result === 'replacement') f.set(snapshot({ seq: 6, turnSeq: 6, controlSeq: 6 }));
      if (result === 'leave') f.chat.leave();
      if (result === 'stop') await f.chat.stop();
      save.resolve(result !== 'failed');
      await pending;
      const asks = f.posts().filter((c) => c.path === '/chat/ask');
      if (result === 'saved') {
        expect(asks).toHaveLength(1);
        expect(asks[0].body).toMatchObject({
          question: 'Draft',
          position: { ...first, offset: 12 },
        });
      } else expect(asks).toHaveLength(0);
      if (result === 'failed') {
        expect(f.view()).toMatchObject({ issue: 'not_sent', paused: true, draft: 'Draft' });
        f.chat.pause(false);
        await tick(1200);
        expect(f.view().drained).toBe(true);
      }
    },
  );

  it('retains the exact frame after generation and local drain until actual exit', async () => {
    const f = fixture(snapshot({ actions: [base, edit], outcome: wait }));
    await f.chat.start(question);
    await tick();
    const board = f.view().board!;
    f.chat.presented(board, shown);
    await tick(30000);
    expect(f.view().drained).toBe(true);
    expect(f.onBoardRelease).not.toHaveBeenCalled();
    f.chat.leave();
    expect(f.onBoardRelease).toHaveBeenCalledWith({
      ownerId: 'owner',
      courseId: 'course',
      id: 'chat',
      turnSeq: 1,
      frame: board,
      publications: [{ seq: 2, event: 1, publicationSeq: 4 }],
      unresolved: undefined,
    });
    f.chat.presented(board, shown);
    f.chat.dispose();
    expect(f.onBoardRelease).toHaveBeenCalledOnce();
  });

  it('reports an unresolved source on exit without treating an abort as a rejected publication', async () => {
    const f = fixture(snapshot({ actions: [edit] }));
    const delivery = Promise.withResolvers<Response>();
    f.respond.mockImplementation((path) =>
      path.endsWith('publications') ? delivery.promise : undefined,
    );
    await f.chat.start(question);
    await tick();
    f.chat.leave();
    expect(f.onBoardRelease).toHaveBeenCalledWith(
      expect.objectContaining({ unresolved: { seq: 2, event: 1 }, publications: [] }),
    );
    delivery.resolve(f.receipt(f.posts()[1].key, 4));
    await tick(100);
    expect(f.view().board).toBeUndefined();
    expect(f.paths()).toHaveLength(3);
  });

  it('does not release a board for a text-only chat', async () => {
    const f = fixture();
    await f.chat.start(question);
    f.chat.leave();
    expect(f.onBoardRelease).not.toHaveBeenCalled();
  });
});

const caught = (from: number, seq: number): Frame => ({ type: 'caught_up', from, seq });
const change = (
  seq: number,
  patch: Partial<Extract<Frame, { type: 'turn' }>> = {},
): Extract<Frame, { type: 'turn' }> => ({
  type: 'turn',
  phase: 'backlog',
  seq,
  controlSeq: 1,
  turnSeq: 1,
  id: 'chat',
  position: null,
  status: 'running',
  fragments: [],
  ...patch,
});
describe('stream recovery', () => {
  it('reopens a torn stream from its last applied record, skips duplicates and drains once on caught-up EOF', async () => {
    const f = fixture(snapshot({ status: 'running', seq: 1 }));
    const text = change(2, { fragments: [fragment('A')] });
    f.respond.mockImplementation((path) => {
      if (path.endsWith('afterSeq=1'))
        return new Response('data: ' + JSON.stringify(text) + '\n\ndata: {"type":');
      if (path.endsWith('afterSeq=2'))
        return stream(text, change(5, { status: 'generated', outcome: wait }), caught(2, 5));
    });
    await f.chat.start(question);
    await tick(30000);
    expect(f.paths()).toEqual([
      '',
      '/chat/snapshot',
      '/chat/events?afterSeq=1',
      '/chat/events?afterSeq=2',
      '/chat/progress',
    ]);
    expect(f.view().fragments).toEqual([fragment('A')]);
    expect(f.onOutcome).toHaveBeenCalledOnce();
  });

  it('replaces a compacted projection rather than appending the snapshot again', async () => {
    const f = fixture(snapshot({ status: 'running', seq: 1 }));
    f.respond.mockImplementation((path) => {
      if (path.includes('/events')) {
        f.set(snapshot({ fragments: [fragment('new')] }));
        return stream({ type: 'resync', reason: 'compacted', from: 1, oldestSeq: 3 });
      }
    });
    await f.chat.open('chat');
    await tick(1000);
    expect(f.view().fragments).toEqual([fragment('new')]);
    expect(f.view().outcome).toBeUndefined();
    expect(f.posts()).toEqual([]);
  });

  it('saves the visible 25 with the interrupt version, never implicitly resumes or voices the discarded suffix', async () => {
    const text = '012345678901234567890123456789';
    const pos = { ...first, offset: 10 };
    const f = fixture(
      snapshot({ seq: 2, status: 'running', position: pos, fragments: [fragment(text)] }),
    );
    let emit!: (frame: Frame) => void;
    f.respond.mockImplementation((path) => {
      if (path.includes('/events'))
        return new Response(
          new ReadableStream({
            start(c) {
              emit = (frame) =>
                c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'));
              emit(caught(2, 2));
            },
          }),
        );
      if (path.endsWith('resume')) return refuse(409, 'RUN_STATE_CONFLICT');
    });
    await f.chat.start(question);
    await tick(480);
    expect(f.view().position?.offset).toBe(25);
    emit(change(4, { phase: 'live', controlSeq: 4, status: 'interrupted', position: pos }));
    await tick(30000);
    expect(f.posts()).toHaveLength(2);
    expect(f.posts()[1].body).toMatchObject({ controlSeq: 4, position: { ...first, offset: 25 } });
    expect(f.speech.handleSegmentSealed).not.toHaveBeenCalled();
    f.set(
      snapshot({
        seq: 5,
        controlSeq: 4,
        position: { ...pos, offset: 25 },
        status: 'interrupted',
        fragments: [fragment(text)],
      }),
    );
    await f.chat.takeControl();
    await tick(30000);
    expect(f.posts().map((p) => p.path)).toEqual(['', '/chat/progress', '/chat/resume']);
    expect(f.posts()[2].body).not.toHaveProperty('position');
    expect(f.view().issue).toBe('conflict');
    expect(f.view().fragments[0].text).toHaveLength(25);
  });
});

describe('ordered effects and outcomes', () => {
  it('waits through all chunks of speech and publishes two edits in order, even for one output record', async () => {
    const f = fixture(
      snapshot({
        fragments: [fragment('A'), fragment('B', 2), fragment('C', 4)],
        actions: [edit, { ...edit, event: 3 }],
        outcome: wait,
      }),
    );
    let seq = 3;
    f.respond.mockImplementation((path, _body, key) =>
      path.includes('publications') || path.includes('progress')
        ? f.receipt(key, ++seq)
        : undefined,
    );
    f.speech.shouldHold.mockReturnValue({ holding: true, segmentDone: 0 });
    await f.chat.start(question);
    await tick(500);
    f.speech.shouldHold.mockReturnValue({ holding: true, segmentDone: 1 });
    await tick(500);
    expect(f.posts()).toHaveLength(1);
    f.speech.shouldHold.mockReturnValue({ holding: false, segmentDone: 2 });
    await tick(500);
    expect(f.view().board?.frameSeq).toBe(5);
    expect(f.speech.handleSegmentSealed).toHaveBeenCalledOnce();
    f.chat.presented(f.view().board!, shown);
    await tick(500);
    expect(f.view().board?.frameSeq).toBe(8);
    expect(f.view().fragments.map((c) => c.text)).toEqual(['A', 'B']);
    f.chat.presented(f.view().board!, shown);
    await tick(500);
    expect(
      f
        .posts()
        .filter((c) => c.body.source)
        .map((c) => c.body.source),
    ).toEqual([
      { seq: 2, event: 1 },
      { seq: 2, event: 3 },
    ]);
    expect(f.view().outcome).toEqual(wait);
  });

  it('restores a confirmed frame before speaking the unsaved suffix, without re-confirmation', async () => {
    const f = fixture(
      snapshot({
        seq: 7,
        actions: [{ ...edit, publication: { publicationSeq: 4, confirmation: 'displayed' } }],
        fragments: [fragment('tail', 2)],
        position: { seq: 2, event: 2, offset: 1 },
      }),
    );
    await f.chat.start(question);
    await tick(500);
    const old = f.view().board!;
    expect(f.view().waiting).toBe('frame');
    f.chat.setPanel(false);
    f.chat.setPanel(true);
    f.chat.presented(old, shown);
    await tick(500);
    expect(f.speech.handleSegmentSealed).not.toHaveBeenCalled();
    f.chat.presented(f.view().board!, shown);
    await tick(500);
    expect(f.speech.handleSegmentSealed.mock.calls[0][2]).toBe('ail');
    expect(
      f
        .posts()
        .slice(1)
        .map((c) => c.body.frame),
    ).toEqual([undefined]);
  });

  it('recovers an inherited pending A before a new base and discards B and old speech on continuation', async () => {
    const pending = { ...edit, publication: { publicationSeq: 4 } };
    const f = fixture(
      snapshot({
        seq: 5,
        controlSeq: 5,
        status: 'interrupted',
        actions: [base, pending, { ...edit, event: 2 }],
        fragments: [fragment('old', 3)],
      }),
    );
    await f.chat.open('chat');
    await tick();
    f.respond.mockImplementation((path, _body, key) => {
      if (path === '/chat/resume') {
        f.set(
          snapshot({
            seq: 8,
            controlSeq: 6,
            actions: [pending, { ...base, seq: 7 }],
            fragments: [{ ...fragment('new', 1), seq: 7 }],
          }),
        );
        return f.receipt(key, 6);
      }
      if (path.endsWith('/frames/7'))
        return Response.json({ kind: 'base', whiteboard: null, digest: 'new' });
    });
    await f.chat.takeControl();
    await tick();
    expect(f.view().board?.frameSeq).toBe(4);
    expect(f.paths().some((p) => p.endsWith('/frames/7'))).toBe(false);
    f.chat.presented(f.view().board!, shown);
    await tick(500);
    expect(f.view().board).toMatchObject({ kind: 'base', whiteboard: null, frameSeq: 7 });
    expect(f.speech.handleSegmentSealed.mock.calls.map((c) => c[2])).toEqual(['new']);
    expect(f.posts().map((c) => c.path)).toEqual([
      '/chat/resume',
      '/chat/progress',
      '/chat/progress',
    ]);
    expect(f.posts()[1].body).toMatchObject({
      controlSeq: 6,
      position: null,
      frame: { publicationSeq: 4 },
    });
  });

  it.each(['completed', 'no_response', 'wait'] as const)(
    'delivers %s and its warning exactly once at drain',
    async (kind) => {
      const outcome = { ...first, event: 1, kind, teachingAgentFailedOrEmpty: true };
      const f = fixture(snapshot({ fragments: [fragment('text')], outcome }));
      await f.chat.open('chat');
      expect(f.view().outcome).toBeUndefined();
      await tick(1000);
      expect(f.view().outcome).toEqual(outcome);
      await f.chat.takeControl();
      await tick(1000);
      expect(f.onOutcome).toHaveBeenCalledOnce();
      expect(f.posts().filter((c) => c.path.endsWith('ask'))).toHaveLength(0);
    },
  );

  it.each([false, true])(
    'starts soft close after draining and cancels on stop (%s)',
    async (stop) => {
      const outcome = {
        ...first,
        event: 1,
        kind: 'soft_close' as const,
        endReason: 'lesson_complete' as const,
        teachingAgentFailedOrEmpty: false,
      };
      const f = fixture(snapshot({ fragments: [fragment('text')], outcome }));
      await f.chat.start(question);
      await tick(15000);
      expect(f.view().outcome).toEqual(outcome);
      expect(f.onSoftClose).not.toHaveBeenCalled();
      if (stop) await f.chat.stop();
      await tick(30000);
      expect(f.onSoftClose).toHaveBeenCalledTimes(stop ? 0 : 1);
    },
  );

  it('only spotlights live, valid targets in the current scene', async () => {
    const spot = { ...first, kind: 'spotlight' as const, sceneId: 'scene', elementId: 'e' };
    const f = fixture(snapshot({ actions: [spot, { ...spot, event: 1, elementId: 'gone' }] }));
    await f.chat.start(question);
    await f.chat.refresh();
    expect(f.spotlight.mock.calls.map(([a]) => a).filter(Boolean)).toEqual([spot]);
    expect(f.posts()).toHaveLength(1);
  });
});

describe('receipts, late changes and authorization', () => {
  it.each([3, 4])(
    'merges publication and confirmation at original source after cursor %d',
    async (cursor) => {
      const publication = { ...edit, publication: { publicationSeq: 4 } };
      const confirmed = {
        ...edit,
        publication: { publicationSeq: 4, confirmation: 'displayed' as const },
      };
      const f = fixture(
        snapshot({
          status: 'running',
          seq: cursor,
          actions: [base, ...(cursor === 4 ? [publication] : [])],
          outcome: wait,
        }),
      );
      f.respond.mockImplementation((path) =>
        path.includes('/events')
          ? stream(
              ...(cursor === 3 ? [change(4, { status: 'generated', actions: [publication] })] : []),
              change(5, { status: 'generated', actions: [confirmed] }),
              caught(cursor, 5),
            )
          : undefined,
      );
      await f.chat.open('chat');
      await tick();
      expect(f.view().board?.frameSeq).toBe(4);
      f.chat.presented(f.view().board!, shown);
      await tick(30000);
      expect(f.onOutcome).toHaveBeenCalledOnce();
      expect(f.posts()).toHaveLength(0);
      f.chat.leave();
      expect(f.onBoardRelease.mock.calls[0][0].publications).toEqual([
        { seq: 2, event: 1, publicationSeq: 4 },
      ]);
    },
  );

  it('preserves a committed publication even when stop wins the response race', async () => {
    const f = fixture(snapshot({ actions: [edit], outcome: wait }));
    const delivery = Promise.withResolvers<Response>();
    f.respond.mockImplementation((path) =>
      path.endsWith('publications') ? delivery.promise : undefined,
    );
    await f.chat.start(question);
    await tick();
    f.set(snapshot({ seq: 4, actions: [{ ...edit, publication: { publicationSeq: 4 } }] }));
    await f.chat.stop();
    await tick();
    const board = f.view().board!;
    expect(board.frameSeq).toBe(4);
    f.chat.presented(board, shown);
    delivery.resolve(f.receipt(f.posts()[1].key, 4));
    await tick(30000);
    expect(f.posts().map((p) => p.path)).toEqual([
      '',
      '/chat/whiteboard/publications',
      '/chat/stop',
    ]);
    f.chat.leave();
    expect(f.onBoardRelease.mock.calls[0][0].unresolved).toBeUndefined();
  });

  it('uses only the original publish intent after access returns and does not lend its control to a fresh page', async () => {
    const initial = snapshot({ actions: [edit] });
    const f = fixture(initial);
    f.respond.mockImplementation((path) =>
      path.endsWith('publications') ? refuse(404, 'NOT_FOUND') : undefined,
    );
    await f.chat.start(question);
    await tick(30000);
    expect(f.view()).toMatchObject({ retryable: true, controller: false });
    expect(f.view().id).toBeUndefined();
    const latest = snapshot({ seq: 4, actions: [{ ...edit, publication: { publicationSeq: 4 } }] });
    const peer = fixture(latest);
    await peer.chat.open('chat');
    await tick();
    peer.chat.presented(peer.view().board!, shown);
    expect(peer.posts()).toEqual([]);
    f.set(latest);
    f.respond.mockImplementation((path, _body, key) =>
      path.endsWith('publications') ? f.receipt(key, 4, true) : undefined,
    );
    await f.chat.retry();
    await tick();
    expect(f.posts()[2]).toEqual(f.posts()[1]);
    expect(f.view().controller).toBe(true);
    expect(f.view().board?.frameSeq).toBe(4);
  });

  it('can recover an accepted start when only the snapshot failed', async () => {
    const f = fixture();
    f.respond
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => refuse(503, 'RUNTIME_UNAVAILABLE'));
    await f.chat.start(question);
    expect(f.view().id).toBe('chat');
    await f.chat.refresh();
    expect(f.view().controller).toBe(true);
    expect(f.posts()).toHaveLength(1);
  });

  it('passes opaque cursors and never treats a failed list as empty', async () => {
    const f = fixture();
    f.respond
      .mockImplementationOnce(() => Response.json({ chats: [], nextCursor: 'a&b' }))
      .mockImplementationOnce(() => refuse(503, 'RUNTIME_UNAVAILABLE'));
    const page = await f.chat.list();
    await expect(f.chat.list(page.nextCursor)).rejects.toMatchObject({ status: 503 });
    expect(f.paths()[1]).toContain('cursor=a%26b');
  });
});

describe('uncertain publication', () => {
  it('does not issue a new ask key when the previous replacement may have committed', async () => {
    const f = fixture();
    await f.chat.start(question);
    f.respond.mockImplementation((path) =>
      path.endsWith('ask') ? refuse(503, 'RUNTIME_UNAVAILABLE') : undefined,
    );
    await f.chat.ask('Next', selection);
    await f.chat.ask('Next', selection);
    expect(f.posts()).toHaveLength(2);
    expect(f.view()).toMatchObject({ retryable: true, draft: 'Next' });
    await f.chat.retry();
    expect(f.posts()[2]).toEqual(f.posts()[1]);
  });

  it('keeps the same key across a manual refresh racing the commit', async () => {
    const f = fixture(snapshot({ actions: [edit] }));
    const lost = Promise.withResolvers<Response>();
    f.respond.mockImplementation((path) =>
      path.endsWith('publications') ? lost.promise : undefined,
    );
    await f.chat.start(question);
    await tick();
    await f.chat.refresh();
    await tick(30000);
    expect(f.posts()).toHaveLength(2);
    expect(f.view()).toMatchObject({ issue: 'publication_unknown', retryable: true });
    f.set(snapshot({ seq: 4, actions: [{ ...edit, publication: { publicationSeq: 4 } }] }));
    f.respond.mockImplementation((path, _body, key) =>
      path.endsWith('publications') ? f.receipt(key, 4, true) : undefined,
    );
    await f.chat.retry();
    await tick();
    expect(f.posts()[2]).toEqual(f.posts()[1]);
    const board = f.view().board!;
    expect(board.frameSeq).toBe(4);
    lost.resolve(f.receipt(f.posts()[1].key, 4));
    await tick();
    expect(f.view().board).toBe(board);
    expect(f.posts()).toHaveLength(3);
  });

  it('retains the learner draft and frozen cutoff beside the authoritative conflict snapshot', async () => {
    const f = fixture(snapshot({ fragments: [fragment('abcdefghijklmnopqrstuvwxyz')] }));
    f.respond.mockImplementation((path) =>
      path.endsWith('ask') ? refuse(409, 'RUN_STATE_CONFLICT') : undefined,
    );
    await f.chat.start(question);
    await tick(390);
    f.set(
      snapshot({
        seq: 4,
        controlSeq: 4,
        fragments: [fragment('abcdefghijklmnopqrstuvwxyz')],
        position: { ...first, offset: 10 },
      }),
    );
    await f.chat.ask('Draft', selection);
    await tick(30000);
    expect(f.view()).toMatchObject({
      issue: 'conflict',
      draft: 'Draft',
      controller: false,
      position: { offset: 10 },
      frozenPosition: { offset: 12 },
    });
    expect(f.posts()).toHaveLength(2);
  });
});

describe('cutoff and board recovery across control changes', () => {
  const published = {
    ...edit,
    publication: { publicationSeq: 4, confirmation: 'displayed' as const },
  };
  const position = { seq: 2, event: 2, offset: 1 };
  const saved = snapshot({ seq: 6, actions: [published], fragments: [fragment('A', 2)], position });

  it.each(['pause', 'takeover', 'save', 'interrupt', 'refresh'])(
    'restores the saved frame while held on %s',
    async (mode) => {
      const f = fixture(saved);
      if (mode === 'takeover') {
        await f.chat.open('chat');
        await Promise.all([f.chat.takeControl(), f.chat.stop()]);
      } else {
        await f.chat.start(question);
        await tick();
        expect(f.view().board?.frameSeq).toBe(4);
        if (mode === 'save') {
          const gate = Promise.withResolvers<boolean>();
          const asking = f.chat.ask('Draft', selection, () => gate.promise);
          await f.chat.stop();
          gate.resolve(true);
          await asking;
        } else {
          f.chat.pause(true);
          if (mode === 'pause') await f.chat.stop();
          else {
            if (mode === 'interrupt')
              f.set({ ...saved, status: 'interrupted', seq: 7, controlSeq: 7 });
            await f.chat.refresh();
          }
        }
      }
      await tick();
      expect(f.view().board?.frameSeq).toBe(4);
      f.chat.presented(f.view().board!, shown);
      await tick(1000);
      expect(f.speech.handleSegmentSealed).not.toHaveBeenCalled();
      expect(f.posts().some((p) => p.path.endsWith('progress') || p.path.endsWith('ask'))).toBe(
        false,
      );
    },
  );

  it('keeps the unsent draft through a conflict and successful takeover', async () => {
    const f = fixture();
    await f.chat.start(question);
    f.set(snapshot({ seq: 4, controlSeq: 4 }));
    f.respond.mockImplementationOnce(() => refuse(409, 'RUN_STATE_CONFLICT'));
    await f.chat.ask('Draft', selection);
    expect(f.view()).toMatchObject({ controller: false, draft: 'Draft' });
    await f.chat.takeControl();
    expect(f.view()).toMatchObject({ controller: true, draft: 'Draft' });
    expect(f.posts().map((c) => c.path)).toEqual(['', '/chat/ask', '/chat/resume']);
  });

  it('does not let a queued ask outlive stop during takeover', async () => {
    const f = fixture();
    await f.chat.open('chat');
    const gate = vi.fn(async () => true);
    await Promise.all([f.chat.takeControl(), f.chat.ask('Draft', selection, gate), f.chat.stop()]);
    expect(gate).not.toHaveBeenCalled();
    expect(f.posts().map((c) => c.path)).toEqual(['/chat/resume', '/chat/stop']);
    expect(f.view()).toMatchObject({ status: 'stopped', draft: 'Draft' });
  });

  it('does not bypass an unresolved replacement with a second gated ask', async () => {
    const f = fixture();
    await f.chat.start(question);
    f.respond.mockImplementationOnce(() => refuse(503, 'RUNTIME_UNAVAILABLE'));
    await f.chat.ask('First', selection);
    const gate = vi.fn(async () => true);
    await f.chat.ask('Second', selection, gate);
    expect(gate).not.toHaveBeenCalled();
    expect(f.posts()).toHaveLength(2);
    expect(f.view()).toMatchObject({ draft: 'First', retryable: true });
  });

  it.each([503, 404])('keeps the queued draft when takeover returns %s', async (status) => {
    const f = fixture();
    await f.chat.open('chat');
    const resume = Promise.withResolvers<Response>();
    f.respond.mockImplementationOnce(() => resume.promise);
    const gate = vi.fn(async () => true);
    const taking = f.chat.takeControl();
    const asking = f.chat.ask('Draft', selection, gate);
    expect(f.view()).toMatchObject({ paused: true, draft: 'Draft' });
    resume.resolve(refuse(status, status === 503 ? 'RUNTIME_UNAVAILABLE' : 'NOT_FOUND'));
    await Promise.all([taking, asking]);
    await f.chat.ask('Second', selection, gate);
    expect(gate).not.toHaveBeenCalled();
    expect(f.posts().map((c) => c.path)).toEqual(['/chat/resume']);
    expect(f.view()).toMatchObject({ controller: false, draft: 'Draft', retryable: true });
  });

  it.each(['plain', 'save'])(
    'keeps a %s draft if another page wins the takeover race',
    async (mode) => {
      const f = fixture();
      await f.chat.open('chat');
      f.respond.mockImplementationOnce((_p, _b, key) => f.receipt(key, 4));
      f.set(snapshot({ seq: 5, controlSeq: 5 }));
      const gate = vi.fn(async () => true);
      await Promise.all([
        f.chat.takeControl(),
        f.chat.ask('Draft', selection, mode === 'save' ? gate : undefined),
      ]);
      expect(f.view()).toMatchObject({ controller: false, draft: 'Draft' });
      expect(gate).not.toHaveBeenCalled();
      expect(f.posts().map((c) => c.path)).toEqual(['/chat/resume']);
    },
  );

  it('freezes once during takeover and gates the ask at the accepted cutoff', async () => {
    const f = fixture(snapshot({ fragments: [fragment('abcdefghijklmnopqrstuvwxyz')] }));
    await f.chat.open('chat');
    await tick(390);
    const stored = { ...first, offset: 25 };
    f.set(snapshot({ fragments: [fragment('abcdefghijklmnopqrstuvwxyz')], position: stored }));
    const taking = f.chat.takeControl();
    const gate = vi.fn(async () => true);
    const ask = f.chat.ask('Draft', selection, gate);
    await f.chat.ask('Duplicate', selection, gate);
    expect(f.view()).toMatchObject({ draft: 'Draft', paused: true });
    await Promise.all([taking, ask]);
    expect(gate).toHaveBeenCalledOnce();
    expect(f.posts().map((c) => c.path)).toEqual(['/chat/resume', '/chat/ask']);
    expect(f.posts()[1].body).toMatchObject({ controlSeq: 4, position: stored, question: 'Draft' });
  });

  it.each(['progress', 'whiteboard/publications'])(
    'accepts a gated ask after a lost %s response',
    async (path) => {
      const f = fixture(
        snapshot(path === 'progress' ? { fragments: [fragment('A')] } : { actions: [edit] }),
      );
      const reply = Promise.withResolvers<Response>();
      f.respond.mockImplementation((p) => {
        if (p.endsWith(path)) return refuse(503, 'RUNTIME_UNAVAILABLE');
        if (p.endsWith('/ask')) return reply.promise;
      });
      await f.chat.start(question);
      await tick(500);
      expect(f.view()).toMatchObject({ retryable: true, issue: 'RUNTIME_UNAVAILABLE' });
      const gate = vi.fn(async () => true);
      const asking = f.chat.ask('Draft', selection, gate);
      await tick();
      expect(gate).toHaveBeenCalledOnce();
      expect(f.view().draft).toBe('Draft');
      expect(f.onBoardRelease).not.toHaveBeenCalled();
      expect(f.posts()[2].body).toMatchObject({
        question: 'Draft',
        position: path === 'progress' ? { ...first, offset: 1 } : null,
      });
      f.set(snapshot({ seq: 5, turnSeq: 5, controlSeq: 5, question: 'Draft' }));
      reply.resolve(f.receipt(f.posts()[2].key, 5));
      await asking;
      expect(f.posts().map((c) => c.path)).toEqual(['', `/chat/${path}`, '/chat/ask']);
      expect(f.view()).toMatchObject({ turnSeq: 5, controller: true, retryable: false });
      expect(f.view().draft).toBeUndefined();
      if (path === 'progress') expect(f.onBoardRelease).not.toHaveBeenCalled();
      else {
        expect(f.onBoardRelease).toHaveBeenCalledOnce();
        expect(f.onBoardRelease.mock.calls[0][0]).toMatchObject({
          id: 'chat',
          turnSeq: 1,
          publications: [],
          unresolved: { seq: 2, event: 1 },
        });
      }
    },
  );

  it('keeps a gated ask through the interrupted checkpoint and uses the new version', async () => {
    const f = fixture(
      snapshot({ seq: 2, status: 'running', fragments: [fragment('abcdefghijklmnopqrstuvwxyz')] }),
    );
    const saving = Promise.withResolvers<Response>();
    let interrupt!: () => void;
    f.respond.mockImplementation((path, _body, key) => {
      if (path.includes('/events'))
        return new Response(
          new ReadableStream({
            start(c) {
              const emit = (e: Frame) =>
                c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(e) + '\n\n'));
              emit(caught(2, 2));
              interrupt = () =>
                emit(change(3, { phase: 'live', controlSeq: 3, status: 'interrupted' }));
            },
          }),
        );
      if (path.endsWith('/progress')) return saving.promise;
      if (path.endsWith('/resume')) {
        f.set(
          snapshot({
            seq: 6,
            controlSeq: 5,
            position: { ...first, offset: 12 },
            fragments: [fragment('abcdefghijkl')],
          }),
        );
        return f.receipt(key, 5);
      }
    });
    await f.chat.start(question);
    await tick(390);
    interrupt();
    await tick();
    expect(f.posts()[1].body.position).toMatchObject({ offset: 12 });
    const taking = f.chat.takeControl();
    const gate = vi.fn(async () => true);
    const ask = f.chat.ask('Draft', selection, gate);
    saving.resolve(f.receipt(f.posts()[1].key, 4));
    await Promise.all([taking, ask]);
    expect(gate).toHaveBeenCalledOnce();
    expect(f.posts().map((c) => c.path)).toEqual([
      '',
      '/chat/progress',
      '/chat/resume',
      '/chat/ask',
    ]);
    expect(f.posts().at(-1)?.body).toMatchObject({
      controlSeq: 5,
      question: 'Draft',
      position: { offset: 12 },
    });
  });

  it.each([true, false])(
    'does not cancel a stopped-turn ask on tab return (save success %s)',
    async (success) => {
      const f = fixture(snapshot({ status: 'stopped', controlSeq: 3 }));
      await f.chat.open('chat');
      const gate = Promise.withResolvers<boolean>();
      const ask = f.chat.ask('Draft', selection, () => gate.promise);
      f.chat.hidden();
      f.chat.visible();
      gate.resolve(success);
      await ask;
      if (success) expect(f.paths()).toEqual(['/chat/snapshot', '/chat/snapshot', '/chat/ask']);
      else expect(f.view()).toMatchObject({ issue: 'not_sent', draft: 'Draft', paused: true });
    },
  );

  it.each([409, 503])('reports only unresolved publications on exit after %s', async (status) => {
    const f = fixture(snapshot({ actions: [base, edit] }));
    f.respond.mockImplementation((path) =>
      path.endsWith('publications')
        ? status === 409
          ? refuse(409, 'RUN_STATE_CONFLICT', 'board_base_changed')
          : refuse(503, 'RUNTIME_UNAVAILABLE')
        : undefined,
    );
    await f.chat.start(question);
    await tick();
    f.chat.leave();
    expect(f.onBoardRelease).toHaveBeenCalledOnce();
    expect(f.onBoardRelease.mock.calls[0][0].unresolved).toEqual(
      status === 409 ? undefined : { seq: 2, event: 1 },
    );
  });
});

describe('playback failures during a learner action', () => {
  it('recovers only the publication when both delivery and the course save fail', async () => {
    const f = fixture(snapshot({ actions: [edit] }));
    const reply = Promise.withResolvers<Response>();
    const save = Promise.withResolvers<boolean>();
    f.respond.mockImplementation((path) =>
      path.endsWith('publications') ? reply.promise : undefined,
    );
    await f.chat.start(question);
    await tick();
    const asking = f.chat.ask('Draft', selection, () => save.promise);
    reply.resolve(refuse(503, 'RUNTIME_UNAVAILABLE'));
    await tick();
    save.resolve(false);
    await asking;
    expect(f.view()).toMatchObject({ draft: 'Draft', paused: true, retryable: true });
    f.respond.mockImplementation(() => undefined);
    f.set(snapshot({ seq: 4, actions: [{ ...edit, publication: { publicationSeq: 4 } }] }));
    await f.chat.retry();
    expect(f.posts()[2]).toEqual(f.posts()[1]);
    expect(f.posts()).toHaveLength(3);
    expect(f.view().draft).toBe('Draft');
  });

  it.each(['progress', 'publications', 'board_base_changed', 'revoked'])(
    'rechecks the saved ask after an in-flight %s failure',
    async (caseName) => {
      const progress = caseName === 'progress';
      const f = fixture(snapshot(progress ? { fragments: [fragment('A')] } : { actions: [edit] }));
      const reply = Promise.withResolvers<Response>();
      const save = Promise.withResolvers<boolean>();
      f.respond.mockImplementation((path, _, key) => {
        if (path.endsWith(progress ? 'progress' : 'publications')) return reply.promise;
        if (path.endsWith('ask')) {
          f.set(snapshot({ seq: 7, turnSeq: 7, controlSeq: 7 }));
          return f.receipt(key, 7);
        }
      });
      await f.chat.start(question);
      await tick(500);
      expect(f.posts()).toHaveLength(2);
      const asking = f.chat.ask('Draft', selection, () => save.promise);
      reply.resolve(
        caseName === 'revoked'
          ? refuse(404, 'NOT_FOUND')
          : caseName === 'board_base_changed'
            ? refuse(409, 'RUN_STATE_CONFLICT', caseName)
            : refuse(503, 'RUNTIME_UNAVAILABLE'),
      );
      await tick();
      expect(f.view().draft).toBe('Draft');
      save.resolve(true);
      await asking;
      if (caseName === 'revoked') {
        expect(f.posts()).toHaveLength(2);
        expect(f.view().id).toBeUndefined();
      } else {
        expect(f.posts().at(-1)?.body).toMatchObject({
          question: 'Draft',
          position: progress ? { ...first, offset: 1 } : null,
        });
        expect(f.posts()).toHaveLength(3);
        expect(f.view().draft).toBeUndefined();
      }
    },
  );

  it.each([true, false])(
    'settles interrupted progress before a failing frame read (saved %s)',
    async (accepted) => {
      const f = fixture(
        snapshot({
          seq: 2,
          status: 'running',
          fragments: [fragment('abcdefghijklmnopqrstuvwxyz', 1)],
          actions: [base],
        }),
      );
      let interrupt!: () => void;
      let frames = 0;
      const saving = Promise.withResolvers<Response>();
      f.respond.mockImplementation((path) => {
        if (path.includes('/events'))
          return new Response(
            new ReadableStream({
              start(c) {
                const emit = (event: Frame) =>
                  c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
                emit(caught(2, 2));
                interrupt = () =>
                  emit(change(3, { phase: 'live', controlSeq: 3, status: 'interrupted' }));
              },
            }),
          );
        if (path.endsWith('/frames/2') && ++frames === 2) return refuse(503, 'RUNTIME_UNAVAILABLE');
        if (path.endsWith('/progress')) return saving.promise;
      });
      await f.chat.start(question);
      await tick(390);
      interrupt();
      await tick();
      expect(frames).toBe(1);
      expect(f.posts()[1].body).toMatchObject({
        controlSeq: 3,
        position: { seq: 2, event: 1, offset: 12 },
      });
      saving.resolve(
        accepted ? f.receipt(f.posts()[1].key, 4) : refuse(503, 'RUNTIME_UNAVAILABLE'),
      );
      await tick();
      expect(frames).toBe(accepted ? 2 : 1);
      expect(f.view()).toMatchObject({
        status: 'interrupted',
        position: { offset: 12 },
        issue: 'RUNTIME_UNAVAILABLE',
      });
      f.set(
        snapshot({
          seq: 4,
          controlSeq: 3,
          status: 'interrupted',
          position: { seq: 2, event: 1, offset: 12 },
          fragments: [fragment('abcdefghijkl', 1)],
        }),
      );
      await f.chat.takeControl();
      expect(f.posts().map((c) => c.path)).toEqual(
        accepted ? ['', '/chat/progress', '/chat/resume'] : ['', '/chat/progress'],
      );
      expect(f.view().retryable).toBe(!accepted);
    },
  );

  it('exposes an uncertain pagehide checkpoint for explicit same-key recovery', async () => {
    const f = fixture(snapshot({ fragments: [fragment('abcdefghijklmnopqrstuvwxyz')] }));
    await f.chat.start(question);
    await tick(390);
    f.respond.mockImplementationOnce(() => refuse(503, 'RUNTIME_UNAVAILABLE'));
    f.chat.pageHide();
    await tick();
    expect(f.view()).toMatchObject({ issue: 'RUNTIME_UNAVAILABLE', retryable: true });
    await f.chat.retry();
    expect(f.posts()[2]).toEqual(f.posts()[1]);
  });
});

describe('unsettled progress across browser actions', () => {
  const text = fragment('abcdefghijklmnopqrstuvwxyz', 1);
  const stored = { seq: 2, event: 1, offset: 10 };
  const visible = { ...stored, offset: 20 };

  async function duringInterrupt() {
    const initial = snapshot({
      seq: 2,
      status: 'running',
      position: stored,
      actions: [base],
      fragments: [text],
    });
    const f = fixture(initial);
    const checkpoint = Promise.withResolvers<Response>();
    const interrupted = { ...initial, seq: 3, controlSeq: 3, status: 'interrupted' as const };
    let interrupt!: () => void;
    f.respond.mockImplementation((path, _, key) => {
      if (path.includes('/events'))
        return new Response(
          new ReadableStream({
            start(c) {
              const emit = (e: Frame) =>
                c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(e) + '\n\n'));
              emit(caught(2, 2));
              interrupt = () =>
                emit(
                  change(3, {
                    phase: 'live',
                    status: 'interrupted',
                    controlSeq: 3,
                    position: stored,
                  }),
                );
            },
          }),
        );
      if (path.endsWith('/progress') && f.posts().length === 2) return checkpoint.promise;
      if (path.endsWith('/ask')) {
        f.set(snapshot({ seq: 4, controlSeq: 4, turnSeq: 4 }));
        return f.receipt(key, 4);
      }
    });
    await f.chat.start(question);
    await tick(330);
    f.set(interrupted);
    interrupt();
    await tick();
    expect(f.posts()[1].body).toMatchObject({ controlSeq: 3, position: visible });
    return { ...f, checkpoint, interrupted };
  }

  it.each(['accepted', 'lost', 'leave', 'takeover'])(
    'does not let refresh discard a leading interrupted cutoff (%s)',
    async (result) => {
      const f = await duringInterrupt();
      const refreshing = f.chat.refresh();
      await tick();
      expect(f.view().position).toEqual(visible);
      expect(f.paths().filter((p) => p.endsWith('snapshot'))).toHaveLength(1);
      if (result === 'leave') f.chat.leave();
      const taking = result === 'takeover' ? f.chat.takeControl() : undefined;
      if (result !== 'lost') f.set({ ...f.interrupted, seq: 4, position: visible });
      f.checkpoint.resolve(
        result === 'lost' ? refuse(503, 'RUNTIME_UNAVAILABLE') : f.receipt(f.posts()[1].key, 4),
      );
      await Promise.all([refreshing, taking]);
      await tick();
      if (result === 'leave') {
        expect(f.view().id).toBeUndefined();
        expect(f.paths().filter((p) => p.endsWith('snapshot'))).toHaveLength(1);
        return;
      }
      expect(f.view().position).toEqual(visible);
      if (!taking) await f.chat.takeControl();
      expect(f.posts().map((c) => c.path)).toEqual(
        result === 'lost' ? ['', '/chat/progress'] : ['', '/chat/progress', '/chat/resume'],
      );
      expect(f.view().retryable).toBe(result === 'lost');
      if (result === 'accepted')
        expect(f.paths().filter((p) => p.endsWith('snapshot'))).toHaveLength(3);
    },
  );

  it('keeps an ask started while refresh waits for the interrupted checkpoint', async () => {
    const f = await duringInterrupt();
    const refreshing = f.chat.refresh();
    const gate = Promise.withResolvers<boolean>();
    const asking = f.chat.ask('Draft', selection, () => gate.promise);
    f.set({ ...f.interrupted, seq: 4, position: visible });
    f.checkpoint.resolve(f.receipt(f.posts()[1].key, 4));
    await refreshing;
    expect(f.paths().filter((p) => p.endsWith('snapshot'))).toHaveLength(1);
    gate.resolve(true);
    await asking;
    expect(f.posts().map((c) => c.path)).toEqual(['', '/chat/progress', '/chat/ask']);
    expect(f.posts()[2].body.position).toEqual(visible);
  });

  it.each(['accepted', 'lost', 'revoked'])(
    'keeps interrupted progress when the course save recheck fails (%s)',
    async (result) => {
      const f = await duringInterrupt();
      const revoked = result === 'revoked';
      f.respond.mockReturnValueOnce(
        revoked ? refuse(403, 'FORBIDDEN') : refuse(503, 'RUNTIME_UNAVAILABLE'),
      );
      const asking = f.chat.ask('Draft', selection, async () => true);
      await tick();
      if (revoked) expect(f.view().id).toBeUndefined();
      if (result === 'accepted') f.set({ ...f.interrupted, seq: 4, position: visible });
      f.checkpoint.resolve(
        result === 'accepted' ? f.receipt(f.posts()[1].key, 4) : refuse(503, 'RUNTIME_UNAVAILABLE'),
      );
      await asking;
      await f.chat.refresh();
      expect(f.posts()).toHaveLength(2);
      if (revoked) {
        expect(f.view().id).toBeUndefined();
        return;
      }
      expect(f.view()).toMatchObject({
        draft: 'Draft',
        position: visible,
        retryable: result === 'lost',
      });
      if (result === 'lost') {
        await f.chat.takeControl();
        expect(f.posts()).toHaveLength(2);
        f.set({ ...f.interrupted, seq: 4, position: visible });
        await f.chat.retry();
        expect(f.posts()[2]).toEqual(f.posts()[1]);
      }
      await f.chat.takeControl();
      expect(f.posts().at(-1)?.path).toBe('/chat/resume');
      expect(f.view().position).toEqual(visible);
    },
  );

  it.each(['saved', 'failed', 'revoked', 'leave', 'replaced', 'stop'])(
    'handles a failed interrupted checkpoint during a course save (%s)',
    async (result) => {
      const f = await duringInterrupt();
      const gate = Promise.withResolvers<boolean>();
      const asking = f.chat.ask('Draft', selection, () => gate.promise);
      f.checkpoint.resolve(
        result === 'revoked' ? refuse(404, 'NOT_FOUND') : refuse(503, 'RUNTIME_UNAVAILABLE'),
      );
      await tick();
      f.chat.visible();
      f.chat.pageHide();
      await tick();
      expect(f.paths().filter((p) => p.endsWith('/frames/2'))).toHaveLength(1);
      expect(f.posts()).toHaveLength(2);
      if (result === 'leave') f.chat.leave();
      if (result === 'replaced') f.set(snapshot({ seq: 5, turnSeq: 5, controlSeq: 5 }));
      if (result === 'stop') await f.chat.stop();
      gate.resolve(result !== 'failed');
      await asking;
      if (result === 'saved') {
        expect(f.posts().map((c) => c.path)).toEqual(['', '/chat/progress', '/chat/ask']);
        expect(f.posts()[2].body).toMatchObject({
          question: 'Draft',
          controlSeq: 3,
          position: visible,
        });
        expect(f.view().draft).toBeUndefined();
      } else if (result === 'stop') {
        expect(f.posts().map((c) => c.path)).toEqual(['', '/chat/progress', '/chat/stop']);
        expect(f.posts()[2].body.position).toEqual(visible);
      } else if (result === 'replaced') {
        expect(f.posts()).toHaveLength(2);
        expect(f.view()).toMatchObject({
          draft: 'Draft',
          issue: 'conflict',
          controller: false,
          turnSeq: 5,
        });
      } else if (result === 'failed') {
        expect(f.view()).toMatchObject({ retryable: true, draft: 'Draft', position: visible });
        f.set({ ...f.interrupted, seq: 4, position: visible });
        await f.chat.retry();
        expect(f.posts()[2]).toEqual(f.posts()[1]);
        expect(f.posts()).toHaveLength(3);
      } else {
        expect(f.view().id).toBeUndefined();
        expect(f.posts()).toHaveLength(2);
      }
    },
  );

  it.each([true, false])(
    'pagehide never replaces an unknown progress key while the save is pending (%s)',
    async (saved) => {
      const fragments = [fragment('a'.repeat(300))];
      const f = fixture(snapshot({ fragments }));
      const reply = Promise.withResolvers<Response>();
      const gate = Promise.withResolvers<boolean>();
      f.respond.mockImplementation((path, _, key) => {
        if (path.endsWith('/progress') && f.posts().length === 2) return reply.promise;
        if (path.endsWith('/ask')) {
          f.set(snapshot({ seq: 5, turnSeq: 5, controlSeq: 5 }));
          return f.receipt(key, 5);
        }
      });
      await f.chat.start(question);
      await tick(2600);
      const earlier = f.posts()[1].body.position as typeof visible;
      const frozen = f.view().position!;
      expect(frozen.offset).toBeGreaterThan(earlier.offset);
      const asking = f.chat.ask('Draft', selection, () => gate.promise);
      reply.resolve(refuse(503, 'RUNTIME_UNAVAILABLE'));
      await tick(3000);
      expect(f.posts()).toHaveLength(2);
      f.chat.pageHide();
      f.chat.pageHide();
      await tick();
      expect(f.posts()).toHaveLength(2);
      gate.resolve(saved);
      await asking;
      if (!saved) {
        f.set(snapshot({ seq: 4, position: earlier, fragments }));
        await f.chat.retry();
        expect(f.posts()[2]).toEqual(f.posts()[1]);
        expect(f.view()).toMatchObject({ paused: true, draft: 'Draft', position: frozen });
        await f.chat.ask('Draft', selection);
      }
      expect(f.posts()).toHaveLength(saved ? 3 : 4);
      expect(f.posts().at(-1)).toMatchObject({ path: '/chat/ask', body: { position: frozen } });
      expect(f.view().draft).toBeUndefined();
    },
  );
});

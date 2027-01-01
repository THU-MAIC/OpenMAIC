// Load the offline model fixture before the server imports its providers.
import { owner, useClassroomWrite } from '../../../kernel/server/classroom-write-fixture';
import { randomUUID } from 'node:crypto';
import { startClassroomTurn } from '@/lib/server/native-chat/admission';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { sha256Canonical } from '@/lib/whiteboard/runtime/validate';
import { createWhiteboardRuntimeService } from '@/lib/whiteboard/runtime/store';
import { readFrames, type ClassroomChatStreamFrame } from '@/runtime/contract/generated/sdk';
import { applyChange } from '@/components/chat/native-runtime/projection';
import { describe, expect, it, vi } from 'vitest';
import { NativeChat } from '@/components/chat/native-runtime/session';
import type { RuntimeClient } from '@/runtime/contract/generated/sdk';
import { useChatList } from '../../../kernel/server/classroom-list-fixture';

function page(client: RuntimeClient, courseId: string) {
  const chat = new NativeChat(client, courseId, owner);
  chat.bind({
    speech: {
      handleSegmentSealed: vi.fn(),
      shouldHold: () => ({ holding: false, segmentDone: 0 }),
      pause: vi.fn(),
      resume: vi.fn(),
      cleanup: vi.fn(),
    },
    visible: () => true,
    hasTarget: () => false,
    spotlight: vi.fn(),
  });
  return chat;
}

describe.skipIf(!process.env.PG_CONTRACT_URL)(
  'Native playback on isolated Runtime listeners',
  () => {
    const app = useClassroomWrite('kernel_native_browser');
    it('takes over after EOF, publishes once and confirms only after display', async () => {
      const { courseId, selection } = await app.course();
      const db = await getServerPersistenceProvider(process.env.DATABASE_URL!);
      const boards = createWhiteboardRuntimeService({
        store: db.runtimeStore,
        resolveLearnerKey: () => owner,
      });
      const initial = await boards.read(courseId);
      const writer = await startClassroomTurn(
        db,
        {
          ownerId: owner,
          kind: 'user',
          channel: 'web',
          roles: new Set(),
          assurance: 'verified',
        },
        {
          stageId: courseId,
          commandId: randomUUID(),
          controllerId: 'initial',
          question: 'Draw',
          selection,
        },
      );
      if (writer.duplicate) throw Error('Expected new chat');
      const { id } = writer;
      const signal = AbortSignal.timeout(10000);
      await writer.append(
        {
          id: randomUUID(),
          events: [
            {
              type: 'whiteboard_base',
              basePin: null,
              sessionId: initial.sessionId,
              lastSeq: initial.lastSeq,
              digest: await sha256Canonical(initial.whiteboard),
            },
            {
              type: 'whiteboard_edit',
              attempt: {
                runId: randomUUID(),
                stepSeq: 0,
                attemptSeq: 0,
                toolCallId: randomUUID(),
                toolName: 'wb_draw_text',
              },
              payload: {
                payloadVersion: 1,
                operationId: randomUUID(),
                operation: {
                  kind: 'element_added',
                  element: {
                    type: 'text',
                    id: 'el-a',
                    left: 10,
                    top: 20,
                    width: 300,
                    height: 40,
                    rotate: 0,
                    content: '<p>A</p>',
                    defaultFontName: 'Arial',
                    defaultColor: '#333333',
                  },
                },
              },
            },
          ],
        },
        signal,
      );
      await writer.append(
        {
          id: randomUUID(),
          events: [{ type: 'generated', sessionClosed: false, teachingAgentFailedOrEmpty: false }],
        },
        signal,
      );
      const saved = () => app.peer.getClassroomChatSnapshot({ id });
      const generated = await saved();
      const chat = page(app.client, courseId);
      try {
        await chat.open(id);
        await expect.poll(() => chat.getSnapshot().waiting).toBe('publication');
        await chat.takeControl();
        await expect
          .poll(() => chat.getSnapshot().issue ?? chat.getSnapshot().waiting)
          .toBe('frame');
        const published = await saved();
        const board = chat.getSnapshot().board!;
        expect(board.frameSeq).toBe(published.seq);
        expect(board.whiteboard).toMatchObject({ elements: [{ id: 'el-a' }] });
        expect(published.actions?.[1]).toEqual({
          kind: 'whiteboard_edit',
          seq: 2,
          event: 1,
          publication: { publicationSeq: published.seq },
        });
        chat.presented(board, { mediaReady: true, painted: true, clearing: false });
        await expect.poll(() => chat.getSnapshot().drained).toBe(true);
        const confirmed = await saved();
        expect(confirmed.actions?.[1]).toMatchObject({
          publication: { confirmation: 'displayed' },
        });
        expect((await boards.read(courseId)).whiteboard).toEqual(board.whiteboard);
        for (const projection of [generated, published]) {
          const response = await app.peer.streamClassroomChatEvents(
            { id, afterSeq: projection.seq },
            { signal },
          );
          for await (const frame of readFrames<ClassroomChatStreamFrame>(response)) {
            if (frame.type === 'turn') applyChange(projection, frame);
          }
          expect(projection).toEqual(confirmed);
        }
      } finally {
        chat.dispose();
      }
    });
    it('persists the UTF-16 cutoff, transfers control to a new page, and reads a sealed turn only on demand', async () => {
      const { courseId, selection } = await app.course();
      const original = page(app.client, courseId);
      const peer = page(app.peer, courseId);
      try {
        await original.start({ kind: 'question', question: 'First', selection });
        await expect
          .poll(() => original.getSnapshot().issue ?? original.getSnapshot().outcome?.kind, {
            timeout: 8000,
          })
          .toBe('wait');
        const { id, position } = original.getSnapshot();
        const saved = await app.peer.getClassroomChatSnapshot({ id: id! });
        expect(position).toEqual(saved.position);
        expect(position?.offset).toBe('A🍎hidden'.length);
        await peer.open(saved.id);
        expect(peer.getSnapshot().controller).toBe(false);
        await peer.takeControl();
        expect(peer.getSnapshot().controller).toBe(true);
        await original.ask('Too late', selection);
        expect(original.getSnapshot()).toMatchObject({ controller: false, draft: 'Too late' });
        await peer.ask('Another', selection);
        await expect
          .poll(() => peer.getSnapshot().issue ?? peer.getSnapshot().outcome?.kind, {
            timeout: 8000,
          })
          .toBe('wait');
        const history = await peer.history();
        expect(history).toMatchObject([
          { kind: 'question', question: 'First', fragments: [{ text: 'A🍎hidden' }] },
        ]);
        await peer.stop();
        expect(peer.getSnapshot()).toMatchObject({
          status: 'stopped',
          controller: false,
          outcome: undefined,
        });
      } finally {
        original.dispose();
        peer.dispose();
      }
    });
  },
);

describe.skipIf(!process.env.PG_CONTRACT_URL)('Native course list', () => {
  const app = useChatList('kernel_native_browser_list');
  it('only lists opening summaries for this course and reads no chat automatically', async () => {
    const course = await app.newCourse(owner);
    const chat = page(app.kernel.as(owner), course);
    try {
      expect(await chat.list()).toEqual({ chats: [] });
      const id = await app.seed(course, owner, 'First');
      await app.replace(course, owner, id, 'Later');
      await app.seed(await app.newCourse(owner), owner, 'Another course');
      expect(await chat.list()).toMatchObject({
        chats: [{ id, courseId: course, questionPreview: 'First' }],
      });
      expect(chat.getSnapshot().id).toBeUndefined();
    } finally {
      chat.dispose();
    }
  });
});

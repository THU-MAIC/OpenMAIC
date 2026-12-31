import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, vi } from 'vitest';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { startClassroomTurn, controlClassroomTurn } from '@/lib/server/native-chat/admission';
import { inspectTurn } from '@/lib/server/native-chat/turn-control';
import type { Selection } from '@/lib/server/native-chat/turn-material';
import { getClassroomChatSnapshot, listClassroomChats } from '@/runtime/handlers/classroom-chats';
import * as http from '@/runtime/server/http';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';
import { bootKernel, type Kernel, servicePrincipal } from './_kernel';

const principal = (ownerId: string) => ({ ...servicePrincipal(ownerId), roles: new Set<string>() });
const selection = (id: string): Selection => ({
  sceneId: courseDocument(id).scenes[0].id,
  agents: [{ source: 'builtin', id: 'default-1' }],
});

export function useChatList(schema: string) {
  let kernel: Kernel;
  const provider = () => getServerPersistenceProvider(process.env.DATABASE_URL!);
  beforeAll(async () => {
    const { createRuntimeRequestListener } = http;
    vi.spyOn(http, 'createRuntimeRequestListener').mockImplementation((options, ...rest) =>
      createRuntimeRequestListener(
        {
          ...options,
          handlers: { ...options.handlers, listClassroomChats, getClassroomChatSnapshot },
        },
        ...rest,
      ),
    );
    kernel = await bootKernel(schema);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await kernel?.close();
  });

  async function newCourse(author: string, stageId: string = randomUUID()) {
    const doc = courseDocument(stageId);
    const actions = [
      { type: 'discussion' as const, id: 'd', topic: 'Private', agentId: 'default-1' },
    ];
    await storeFor(kernel.pool, author).saveDocument({
      ...doc,
      scenes: [{ ...doc.scenes[0], actions }],
    });
    return stageId;
  }
  async function start(stageId: string, owner: string, question: string, leaseMs = 600_000) {
    const writer = await startClassroomTurn(
      await provider(),
      principal(owner),
      {
        stageId,
        commandId: randomUUID(),
        controllerId: 'page',
        question,
        selection: { ...selection(stageId), ...(!question && { discussionActionId: 'd' }) },
      },
      leaseMs,
    );
    if (writer.duplicate) throw Error('Expected a new chat');
    return writer;
  }
  async function replace(stageId: string, owner: string, instanceId: string, question: string) {
    const db = await provider();
    const { turnSeq, controlSeq } = await inspectTurn(db, {
      stageId,
      instanceId,
      learnerKey: owner,
    });
    return controlClassroomTurn(db, principal(owner), instanceId, {
      type: 'replace',
      turnSeq,
      controlSeq,
      position: null,
      commandId: randomUUID(),
      controllerId: 'page',
      question,
      selection: selection(stageId),
    });
  }
  return {
    get kernel() {
      return kernel;
    },
    newCourse,
    start,
    replace,
    seed: async (courseId: string, owner: string, question: string) =>
      (await start(courseId, owner, question)).id,
    list: (owner: string, courseId: string, extra?: { limit?: number; cursor?: string }) =>
      kernel.as(owner).listClassroomChats({ courseId, ...extra }),
  };
}

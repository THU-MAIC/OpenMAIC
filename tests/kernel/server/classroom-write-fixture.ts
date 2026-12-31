import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, vi } from 'vitest';
import { createClassroomHost } from '@/lib/server/native-chat/classroom-host';
import {
  createRuntimeClient,
  type ClassroomChatSnapshot,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';
import {
  getClassroomChatSnapshot,
  streamClassroomChatEvents,
} from '@/runtime/handlers/classroom-chats';
import { classroomCommands } from '@/runtime/handlers/classroom-commands';
import * as http from '@/runtime/server/http';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';
import { bootKernel, type Kernel, SERVICE_KEY, servicePrincipal } from './_kernel';

const stream = vi.hoisted(() => vi.fn());
export { stream };
vi.mock('@/lib/ai/llm', () => ({ streamLLM: stream }));
vi.mock('@/lib/server/resolve-model', () => ({
  resolveModel: async () => ({
    model: { provider: 'test.provider', modelId: 'offline' },
    providerId: 'test',
    apiKey: 'offline',
  }),
}));
vi.mock('@/lib/server/web-search-config', () => ({
  resolveClassroomWebSearchConfig: async () => undefined,
}));
vi.mock('@/lib/server/web-fetch-config', () => ({ resolveWebFetchCapability: async () => null }));

export const owner = 'user:writer';
export const A = 'A'.repeat(43),
  B = 'B'.repeat(43);
const agentId = 'default-1';

export function control({ turnSeq, controlSeq }: ClassroomChatSnapshot, controllerToken = A) {
  return { turnSeq, controlSeq, controllerToken };
}

export function useClassroomWrite(schema: string) {
  let kernel: Kernel, peer: RuntimeClient, second: Awaited<ReturnType<typeof http.listen>>;
  const hosts: ReturnType<typeof createClassroomHost>[] = [];
  beforeAll(async () => {
    // Register the commands only here. The listeners share storage and manage their tasks independently.
    const { createRuntimeRequestListener, listenWith } = http;
    let opening: ReturnType<typeof listenWith> | undefined;
    vi.spyOn(http, 'createRuntimeRequestListener').mockImplementation((options, ...rest) => {
      const open: http.ListenerFactory = (streams, stopping) => {
        const tasks = createClassroomHost(5000);
        hosts.push(tasks);
        const handlers = {
          ...options.handlers,
          ...classroomCommands(tasks, { workspaceId: null, timeoutMs: 60000 }),
          getClassroomChatSnapshot,
          streamClassroomChatEvents,
        };
        return createRuntimeRequestListener({ ...options, handlers }, streams, stopping);
      };
      opening ??= listenWith(open, '127.0.0.1', 0);
      return open(...(rest as Parameters<typeof open>));
    });
    kernel = await bootKernel(schema);
    second = await opening!;
    peer = createRuntimeClient({
      baseUrl: 'http://127.0.0.1:' + second.address.port,
      token: SERVICE_KEY,
      principal: servicePrincipal(owner),
    });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await Promise.all([second?.close(), ...hosts.map((host) => host.close())]);
    await kernel?.close();
  });
  beforeEach(() => {
    let callChild = true;
    stream.mockReset().mockImplementation((_: unknown, source: string) => ({
      fullStream: (async function* () {
        const director = source === 'pi-chat-director';
        if (director) {
          const call = callChild
            ? { toolName: 'call_agent', input: { agentId, instruction: 'Go' } }
            : { toolName: 'cue_user', input: { prompt: 'Your turn?' } };
          callChild = !callChild;
          yield { type: 'tool-call', toolCallId: randomUUID(), ...call };
        } else yield { type: 'text-delta', text: 'A🍎hidden' };
        yield {
          type: 'finish',
          finishReason: director ? 'tool-calls' : 'stop',
          totalUsage: { inputTokens: 0, outputTokens: 0 },
        };
      })(),
      usage: new Promise(() => {}),
    }));
  });
  async function course(shared = false) {
    const courseId = randomUUID();
    const doc = courseDocument(courseId);
    const actions = [{ id: 'd1', type: 'discussion' as const, topic: 'TopicXY', agentId }];
    await storeFor(kernel.pool, shared ? 'user:author' : owner).saveDocument({
      ...doc,
      scenes: [{ ...doc.scenes[0], actions }],
    });
    const selection = {
      sceneId: doc.scenes[0].id,
      agents: [{ source: 'builtin' as const, id: agentId }],
    };
    const input = (
      question = 'Q1',
      controllerToken = A,
      idempotencyKey: string = randomUUID(),
    ) => ({
      idempotencyKey,
      body: { courseId, kind: 'question' as const, question, controllerToken, selection },
    });
    return { courseId, selection, input };
  }
  return {
    get kernel() {
      return kernel;
    },
    get client() {
      return kernel.as(owner);
    },
    get peer() {
      return peer;
    },
    course,
  };
}

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import * as classrooms from '@/lib/server/native-chat/classroom-host';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';
import { bootKernel } from './_kernel';

vi.mock('@/lib/server/resolve-model', () => ({
  resolveModel: async () => ({ model: {}, providerId: 'test', apiKey: 'offline' }),
}));
vi.mock('@/lib/server/web-search-config', () => ({
  resolveClassroomWebSearchConfig: async () => undefined,
}));
vi.mock('@/lib/server/web-fetch-config', () => ({ resolveWebFetchCapability: async () => null }));

// Capture the listener's private host without registering a public command.
it.skipIf(!process.env.PG_CONTRACT_URL).each(['close', 'SIGINT', 'SIGTERM'] as const)(
  'drains classroom admission on %s before the Runtime closes',
  async (method) => {
    const factory = vi.spyOn(classrooms, 'createClassroomHost');
    const signal = method === 'close' ? 'SIGTERM' : method;
    const previous = new Set(process.listeners(signal));
    const kernel = await bootKernel('chat_shutdown_' + randomUUID().replaceAll('-', ''));
    const release = Promise.withResolvers<void>();
    try {
      const host = factory.mock.results[0].value as ReturnType<
        typeof classrooms.createClassroomHost
      >;
      const stageId = randomUUID(),
        ownerId = 'user:teacher';
      await storeFor(kernel.pool, ownerId).saveDocument(courseDocument(stageId));
      const provider = await getServerPersistenceProvider(process.env.DATABASE_URL!);
      const entered = Promise.withResolvers<void>();
      const request = host.submit(
        {
          ...provider,
          async reserveGeneration() {
            entered.resolve();
            await release.promise;
          },
        },
        { kind: 'user', ownerId, channel: 'web', roles: new Set(), assurance: 'verified' },
        {
          start: {
            stageId,
            controllerId: 'tab',
            commandId: randomUUID(),
            question: 'Hello',
            selection: {
              sceneId: stageId + '-scene',
              agents: [{ source: 'builtin', id: 'default-1' }],
            },
          },
        },
        { workspaceId: null, timeoutMs: 15000 },
      );
      await Promise.race([entered.promise, request]);
      // Invoke only the new listener. Sending a signal to Vitest itself
      // would also shut down the test runner.
      if (method !== 'close') {
        const listener = process.listeners(method).find((fn) => !previous.has(fn));
        listener!(method);
        expect(existsSync(kernel.handle.connectionFile)).toBe(false);
      }
      let drained = false;
      const closed = kernel.handle.close().then(() => {
        drained = true;
      });
      // Let the idle HTTP listener close while the admission still holds its slot.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(drained).toBe(false);
      release.resolve();
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
      await closed;
      expect(
        (await kernel.pool.query('SELECT 1 FROM runtime_sessions WHERE stage_id=$1', [stageId]))
          .rowCount,
      ).toBe(0);
    } finally {
      release.resolve();
      await kernel.close();
      factory.mockRestore();
    }
  },
);

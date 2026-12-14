import { fork } from 'node:child_process';
import { on } from 'node:events';
import type { NextRequest } from 'next/server';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';

const url = process.env.PG_CONTRACT_URL;
it.skipIf(!url)(
  'relays a visibility POST to the process that issued the query',
  async () => {
    const pool = new Pool({ connectionString: url });
    vi.stubEnv('DATABASE_URL', url!);
    vi.stubEnv('PERSISTENCE_SHARED_OWNER_ID', '');
    vi.doMock('@/lib/persistence/server-provider', () => ({
      getServerPersistenceProvider: async () => ({ pool }),
    }));
    const { POST } = await import('@/app/api/chat/pi/whiteboard-visibility/route');
    const child = fork(new URL('./visibility-listener.ts', import.meta.url), {
      execArgv: ['--import', 'tsx'],
    });
    const post = async (
      queryId: string,
      visibility: string,
      stageId = 'stage-1',
      cookie = '66666666-6666-4666-8666-666666666666',
    ) =>
      POST(
        new Request('http://localhost/api/chat/pi/whiteboard-visibility', {
          method: 'POST',
          headers: { cookie: 'anonymous_id=' + cookie },
          body: JSON.stringify({ queryId, visibility, stageId }),
        }) as NextRequest,
      );
    try {
      const messages = on(child, 'message', { close: ['exit'] });
      for (const expected of ['open', 'closed']) {
        const [{ queryId }] = (await messages.next()).value;
        const other = expected === 'open' ? 'closed' : 'open';
        expect((await post(queryId, other, 'wrong-stage')).status).toBe(202);
        expect(
          (await post(queryId, other, 'stage-1', '77777777-7777-4777-8777-777777777777')).status,
        ).toBe(202);
        expect((await post(queryId, expected)).status).toBe(202);
        expect((await messages.next()).value[0]).toEqual({ value: expected });
      }
    } finally {
      child.kill();
      vi.doUnmock('@/lib/persistence/server-provider');
      vi.unstubAllEnvs();
      await pool.end();
    }
  },
  15000,
);

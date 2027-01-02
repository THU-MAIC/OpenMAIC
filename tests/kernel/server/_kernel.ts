/**
 * The Runtime kernel in this process over a schema of its own, driven the way
 * a client drives it: through the generated SDK and the connection file. Only
 * the workers are left out; a test drives its runs with step fakes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Pool } from 'pg';

import {
  createRuntimeClient,
  readFrames,
  type ConnectionFile,
  type Principal,
  type RuntimeClient,
} from '@/runtime/contract/generated/sdk';
import { startRuntime, type RuntimeHandle } from '@/runtime/start';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { stopAgentEventNotifyBus } from '@/lib/server/agent-runtime/event-notify-bus';
import { executeGenerationRun } from '@/lib/server/generation/run/engine';
import { defaultRunStepServices, type RunStepServices } from '@/lib/server/generation/run/services';
import {
  claimNextGenerationRun,
  resetGenerationRunSchemaForTests,
} from '@/lib/server/generation/run/store';
import type { SceneOutline } from '@/lib/types/generation';

export const SERVICE_KEY = 's'.repeat(40);

export const MODEL_CONFIG = {
  layer: {
    source: 'deployment' as const,
    config: {
      providers: { main: { preset: 'openai', apiKey: 'test-key' } },
      slots: { llm: 'main:gpt-4o-mini' },
    },
  },
  legacy: false,
  notices: [],
};

export interface Kernel {
  pool: Pool;
  handle: RuntimeHandle;
  connection: ConnectionFile;
  /** A client acting for `ownerId` with the service key. */
  as(ownerId: string): RuntimeClient;
  /** A raw request for `ownerId` with the service key. */
  fetch(ownerId: string, path: string, init?: RequestInit): Promise<Response>;
  /** The connection file's client: the local token. */
  local: RuntimeClient;
  close(): Promise<void>;
}

export function servicePrincipal(ownerId: string): Principal {
  return {
    ownerId,
    kind: ownerId.startsWith('anon:') ? 'anonymous' : 'user',
    roles: [],
    assurance: 'verified',
  };
}

export async function bootKernel(schema: string): Promise<Kernel> {
  const contractUrl = process.env.PG_CONTRACT_URL!;
  const previous = {
    DATABASE_URL: process.env.DATABASE_URL,
    ASSET_S3_BUCKET: process.env.ASSET_S3_BUCKET,
  };
  const admin = new Pool({ connectionString: contractUrl });
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: contractUrl, options: `-c search_path=${schema}` });
  const databaseUrl = `${contractUrl}${contractUrl.includes('?') ? '&' : '?'}application_name=${schema}`;
  process.env.DATABASE_URL = databaseUrl;
  process.env.ASSET_S3_BUCKET = '';
  resetGenerationRunSchemaForTests();
  await getServerPersistenceProvider(databaseUrl, () => pool);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-kernel-'));
  const handle = await startRuntime({
    workers: false,
    // Serves browsers too, beside the callers with a key or a token.
    httpRoutes: [],
    env: {
      OPENMAIC_RUNTIME_CONNECTION_FILE: path.join(directory, 'connection.json'),
      OPENMAIC_RUNTIME_SERVICE_KEY: SERVICE_KEY,
    },
  });
  const connection = JSON.parse(fs.readFileSync(handle.connectionFile, 'utf8')) as ConnectionFile;
  const as = (ownerId: string) =>
    createRuntimeClient({
      baseUrl: connection.url,
      token: SERVICE_KEY,
      principal: servicePrincipal(ownerId),
    });
  return {
    pool,
    handle,
    connection,
    as,
    fetch: (ownerId, requestPath, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${SERVICE_KEY}`);
      headers.set(
        'x-openmaic-principal',
        Buffer.from(JSON.stringify(servicePrincipal(ownerId))).toString('base64url'),
      );
      return fetch(connection.url + requestPath, { ...init, headers });
    },
    local: createRuntimeClient({ baseUrl: connection.url, token: connection.token }),
    async close() {
      await handle.close();
      await stopAgentEventNotifyBus();
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      resetGenerationRunSchemaForTests();
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

/** The frames of a stream until `until` holds for one (included), then the stream is closed. */
export async function framesUntil<Frame>(
  response: Response,
  until: (frame: Frame) => boolean,
): Promise<Frame[]> {
  const frames: Frame[] = [];
  for await (const frame of readFrames<Frame>(response)) {
    frames.push(frame);
    if (until(frame)) return frames;
  }
  throw new Error(`The stream ended after ${JSON.stringify(frames)}`);
}

export const OUTLINES: SceneOutline[] = [
  { id: 'o1', type: 'slide', title: 'Intro', description: 'Why', keyPoints: ['a'], order: 1 },
  { id: 'o2', type: 'slide', title: 'Body', description: 'How', keyPoints: ['b'], order: 2 },
];

const teacher = {
  id: 'gen-teacher',
  name: 'Ada',
  role: 'teacher',
  persona: 'Patient.',
  avatar: '/avatars/teacher.png',
  color: '#3b82f6',
  priority: 10,
};

/** Every model call answered at once; the rest of the run is real. */
export function fakeServices(overrides: Partial<RunStepServices> = {}): RunStepServices {
  return {
    ...defaultRunStepServices,
    research: async () => null,
    outline: async (_owner, _input, ctx) => {
      OUTLINES.forEach((outline, index) => ctx.emit?.({ type: 'outline', data: outline, index }));
      return {
        outlines: OUTLINES,
        languageDirective: 'Use English.',
        courseTitle: 'Plants',
        taskEngineMode: false,
      };
    },
    agentProfiles: async () => [teacher, { ...teacher, id: 'gen-student', role: 'student' }],
    sceneContent: async (_owner, input) => ({
      content: { elements: [], remark: input.outline.title } as never,
      effectiveOutline: input.outline,
    }),
    sceneActions: async (_owner, input) => ({
      scene: {
        id: `scene-${input.outline.id}`,
        stageId: input.stageId,
        type: 'slide',
        title: input.outline.title,
        order: input.outline.order,
        content: {
          type: 'slide',
          canvas: {
            id: `slide-${input.outline.id}`,
            viewportSize: 1000,
            viewportRatio: 0.5625,
            theme: {
              backgroundColor: '#fff',
              themeColors: ['#000'],
              fontColor: '#000',
              fontName: 'Inter',
            },
            elements: [],
          },
        },
        actions: [],
      } as never,
      previousSpeeches: [],
    }),
    narrationTarget: async () => null,
    narrateClip: async () => null,
    mediaConnections: async () => ({ image: { status: 'off' }, video: { status: 'off' } }),
    parallelSceneConcurrency: () => 0,
    sleep: async () => undefined,
    ...overrides,
  };
}

/** Execute the run to its next stop, as a worker would. */
export async function drive(runId: string, services = fakeServices()) {
  const claimed = await claimNextGenerationRun('worker-a', {
    leaseTtlMs: 60_000,
    maxTakeovers: 3,
    runId,
  });
  if (!claimed) return null;
  return executeGenerationRun(claimed, { services, signal: new AbortController().signal });
}

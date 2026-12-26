import { HOST_STATE_START, HOST_STATE_END } from '@/lib/ai/request-state-tail';
import { requestStateTail } from '@/lib/agent/runtime/request-state-tail';
import zhCN from '@/lib/i18n/locales/zh-CN.json';
import { conversationSuggestions } from '@/lib/pbl/v3/presentation';
/** Real PG + local Python execution. The model is a script of provider frames; the runner, its tools and the learner's commands are real. No cloud or live model calls. */
import { beforeAll, afterAll, describe, expect, it, vi, onTestFinished } from 'vitest';
import { randomUUID } from 'node:crypto';
import { DECISION_RESPONSE_MAX_LENGTH } from '@/lib/pbl/v3/domain/orchestration/decisions';
import { projectSchema } from '@/lib/pbl/v3/domain/project/project-schema';
import { mkdtemp, readFile, writeFile, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { PgAssetStore, ensureAssetSchema } from '@openmaic/storage/asset/pg';
import { PgAssetByteStore } from '@openmaic/storage/asset/pg-bytes';
import { PgDocumentStore, ensureDocumentSchema } from '@openmaic/storage/document/pg';
import { ensureStageMetaSchema, claimStageMeta } from '@/lib/persistence/stage-meta';
import { createOwnerBoundDocumentStore } from '@/lib/persistence/owner-bound-document-store';
import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { ensurePBLProjectSchema } from '@/lib/persistence/pbl-projects';
import { callerScope } from '@/lib/server/service-calls/scope';
import type { ServiceCaller } from '@/lib/server/service-calls/types';
import { installProjectPackage } from '@/lib/server/pbl-v3/project-resolver';
import {
  packageBuiltin,
  fourStageStudyProject,
  validateProjectPackage,
  indexProjectFiles,
  type ProjectDescriptor,
} from '@/lib/server/pbl-v3/project-package';
import { WORKSPACE_FILE_RUNNER } from '@/lib/server/sandbox/workspace-archive';
import { workbenchCommand, workbenchView } from '@/lib/server/pbl-v3/workbench';
import { issuePreviewGrant, verifyPreviewGrant } from '@/lib/server/sandbox/preview';
import { PREVIEW_GRANT_TTL_MS } from '@/scripts/sandbox-preview-policy.mjs';
import { applicationRequest } from '@/lib/server/pbl-v3/application';
import type { ModelMessage } from 'ai';
import { PgAgentSessionStore, ensureAgentSessionSchema } from '@openmaic/storage/agent-session/pg';
import { listAgentUserMessages } from '@/lib/server/agent-runtime/user-messages';
import { visibleProductLabels } from '@/lib/server/pbl-v3/ui-labels';
import { refuseCourseReads } from '../../helpers/course-access';
// This file runs real PostgreSQL and local Python I/O. Explicit race/lock deadlines stay intact.
vi.setConfig({ testTimeout: 15_000 });
vi.mock('server-only', () => ({}));
vi.mock('@/lib/server/courses/access', async (original) =>
  (await import('../../helpers/course-access')).revocableCourseAccess(original),
);
const mocked = vi.hoisted(() => ({
  pool: undefined as unknown,
  agents: undefined as unknown,
  root: '',
  missing: new Set<string>(),
  failInspect: false,
  failImport: false,
  failExport: false,
  loseWriteAck: false,
  rejectWrite: false,
  loseCreateAck: false,
  hideDiscovery: false,
  creates: [] as string[],
  renewals: [] as string[],
  lifetimeMs: 300_000,
  terminals: new Map<string, number>(),
  inputs: [] as string[],
  objects: new Map<string, Uint8Array>(),
  responses: [] as Array<Array<Record<string, unknown>>>,
  reportAnalysis: vi.fn(),
  liveNotifications: false,
  modelCalls: 0,
  modelRequests: [] as ModelMessage[][],
  modelSystems: [] as (string | undefined)[],
  modelTools: [] as string[][],
  modelThinking: [] as unknown[],
  beforeModelFrames: undefined as (() => Promise<void>) | undefined,
}));
// The commands are POSIX shell for the Linux sandbox. On Windows the `sh` of Git for Windows
// runs them, and must not rewrite their arguments as Windows paths.
const onWindows = process.platform === 'win32';
const sandboxShell = (command: string, options: { cwd: string; timeout: number }) =>
  promisify(execFile)(onWindows ? 'sh' : '/bin/sh', ['-c', command], {
    ...options,
    ...(onWindows && {
      env: {
        ...process.env,
        MSYS_NO_PATHCONV: '1',
        PYTHONPATH: join(process.cwd(), 'tests/fixtures/windows-python'),
      },
    }),
  });
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({
    pool: mocked.pool,
    runtimeStore: { listSessions: async () => [], getSession: async () => undefined },
    assetStore: new PgAssetStore(mocked.pool as Pool, {
      withTransaction: async (fn) => {
        const db = await (mocked.pool as Pool).connect();
        try {
          await db.query('BEGIN');
          const result = await fn(db);
          await db.query('COMMIT');
          return result;
        } catch (error) {
          await db.query('ROLLBACK');
          throw error;
        } finally {
          db.release();
        }
      },
      byteStore: new PgAssetByteStore(mocked.pool as Pool),
    }),
    assetStoreIn: (db: Pool) =>
      new PgAssetStore(db, {
        withTransaction: (fn) => fn(db),
        byteStore: new PgAssetByteStore(mocked.pool as Pool),
      }),
    withTransaction: async (fn: (db: unknown) => Promise<unknown>) => {
      const db = await (mocked.pool as Pool).connect();
      try {
        await db.query('BEGIN');
        const result = await fn(db);
        await db.query('COMMIT');
        return result;
      } catch (e) {
        await db.query('ROLLBACK');
        throw e;
      } finally {
        db.release();
      }
    },
  }),
}));
vi.mock('@/lib/server/pbl-v3/report-analysis', () => ({
  analyzeLearningReport: mocked.reportAnalysis,
}));
vi.mock('@/lib/server/agent-runtime/store', () => ({
  getAgentSessionStore: async () => mocked.agents,
  withAgentSessionClaim: async <T>(operation: (store: PgAgentSessionStore) => Promise<T>) =>
    operation(mocked.agents as PgAgentSessionStore),
}));
vi.mock('@/lib/server/model-config/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/model-config/runtime')>()),
  assertWorkspaceModelsAuthorized: async () => {},
  backgroundWorkspaceId: async (owner: string) => owner,
}));
vi.mock('@/lib/persistence/asset-byte-store', () => ({
  configuredS3Bucket: () => null,
  resolveConfiguredAssetByteStore: async () => ({
    writesOutsideRegistryDatabase: true,
    withPrefix: (prefix: string) => ({
      write: async (hash: string, bytes: Uint8Array) => {
        mocked.objects.set(prefix + hash, Uint8Array.from(bytes));
      },
      read: async (hash: string) => mocked.objects.get(prefix + hash) ?? null,
      delete: async (hash: string) => {
        mocked.objects.delete(prefix + hash);
      },
    }),
  }),
}));
vi.mock('@/lib/server/sandbox/settings', () => ({
  assertSandboxSettingsRevision: async () => {},
  resolvedSandboxConfig: async () => ({
    fingerprint: 'test',
    settingsRevision: 0,
    lifetimeMs: mocked.lifetimeMs,
    // One owner runs the whole file; many fixtures intentionally leave their environment running.
    maxActive: 200,
    maxActivePerOwner: 200,
  }),
}));
vi.mock('@/lib/server/sandbox/providers/e2b-compatible', () => ({
  E2BCompatibleSandboxProvider: class {
    async create(id: string) {
      mocked.creates.push(id);
      await mkdir(join(mocked.root, id), { recursive: true });
      if (mocked.loseCreateAck) throw new Error('Create acknowledgement lost');
      return { id, state: 'running' };
    }
    async find(id: string) {
      return mocked.hideDiscovery ? [] : [{ id, state: 'running' }];
    }
    async inspect(id: string) {
      if (mocked.failInspect) throw new Error('Provider unavailable');
      return mocked.missing.has(id) ? null : { id, state: 'running' };
    }
    async renew(id: string) {
      if (mocked.missing.has(id)) throw new Error('Environment missing');
      mocked.renewals.push(id);
    }
    async *exportWorkspace(id: string) {
      if (mocked.failExport) throw new Error('Checkpoint export unavailable');
      const files: Record<string, string> = {};
      const walk = async (dir: string, prefix = '') => {
        for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
          a.name.localeCompare(b.name),
        )) {
          if (
            entry.name.startsWith('.command-') ||
            ['__pycache__', 'target', '.venv'].includes(entry.name)
          )
            continue;
          const path = prefix + entry.name;
          if (entry.isDirectory()) await walk(join(dir, entry.name), path + '/');
          else files[path] = await readFile(join(dir, entry.name), 'utf8');
        }
      };
      await walk(join(mocked.root, id));
      yield Buffer.from(JSON.stringify(files));
    }
    async destroy(id: string) {
      mocked.missing.add(id);
    }
    async importWorkspace(id: string, _operation: string, source: AsyncIterable<Uint8Array>) {
      if (mocked.failImport) throw new Error('Interrupted restore');
      const chunks = [];
      for await (const chunk of source) chunks.push(chunk);
      const files = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, string>;
      for (const [name, text] of Object.entries(files)) {
        await mkdir(dirname(join(mocked.root, id, name)), { recursive: true });
        await writeFile(join(mocked.root, id, name), text);
      }
    }
    async initializeWorkspace() {}
    async readText(id: string, _operation: string, path: string, _signal?: AbortSignal) {
      path = path.replace(/^\/home\/user\/project\//, '');
      return readFile(join(mocked.root, id, path), 'utf8');
    }
    async readTexts(id: string, operation: string, paths: readonly string[], signal?: AbortSignal) {
      const pairs: [string, string][] = [];
      for (const path of paths) {
        signal?.throwIfAborted();
        pairs.push([path, await this.readText(id, operation, path, signal)]);
        signal?.throwIfAborted();
      }
      return Object.fromEntries(pairs);
    }
    async writeText(id: string, _operation: string, path: string, text: string) {
      if (mocked.rejectWrite) throw new Error('Write refused');
      path = path.replace(/^\/home\/user\/project\//, '');
      await mkdir(dirname(join(mocked.root, id, path)), { recursive: true });
      await writeFile(join(mocked.root, id, path), text);
      if (mocked.loseWriteAck) throw new Error('Write acknowledgement lost');
    }
    async listWorkspace(id: string) {
      const result: { path: string; kind: string; size: number }[] = [];
      const walk = async (dir: string, prefix = '') => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          if (
            entry.name.startsWith('.command-') ||
            ['__pycache__', 'target', '.venv'].includes(entry.name)
          )
            continue;
          const path = prefix + entry.name;
          if (entry.isDirectory()) await walk(join(dir, entry.name), path + '/');
          else result.push({ path, kind: 'file', size: 0 });
        }
      };
      await walk(join(mocked.root, id));
      return result;
    }
    async mutateFile(
      id: string,
      _operation: string,
      input: {
        action: string;
        path: string;
        destination?: string;
        text?: string;
        expectedHash?: string;
      },
    ) {
      const transfer = join(mocked.root, `mutation-${randomUUID()}`);
      await writeFile(transfer, JSON.stringify(input));
      await promisify(execFile)('python3', [
        '-c',
        WORKSPACE_FILE_RUNNER.replace(
          "root='/home/user/project'",
          `root=${JSON.stringify(join(mocked.root, id))}`,
        ),
        input.action,
        Buffer.from(input.path).toString('base64'),
        transfer,
      ]);
    }
    async previewLifetime() {
      return Date.now() + 60000;
    }
    async nativePreview() {
      return {
        url: 'https://8000-example.provider.test',
        headers: { 'e2b-traffic-access-token': 'test' },
      };
    }
    async createTerminal(_id: string, _op: string, terminal: string) {
      mocked.terminals.set(terminal, 123);
      return 123;
    }
    async findTerminal(_id: string, _op: string, terminal: string) {
      return mocked.terminals.get(terminal) ?? null;
    }
    async terminalInput(_id: string, _op: string, _pid: number, data: string) {
      mocked.inputs.push(data);
    }
    async resizeTerminal() {}
    async closeTerminal() {
      mocked.terminals.clear();
    }
    async observeApplication(id: string, _operation: string, command: string) {
      const { stdout } = await sandboxShell(command, {
        cwd: join(mocked.root, id),
        timeout: 5_000,
      });
      return stdout;
    }
    async startCommand(id: string, _operation: string, input: { id: string; command: string }) {
      let stdout = '',
        stderr = '',
        exitCode = 0;
      try {
        const result = await sandboxShell(input.command, {
          cwd: join(mocked.root, id),
          timeout: 10000,
        });
        stdout = result.stdout;
        stderr = result.stderr;
      } catch (e) {
        const error = e as { stdout?: string; stderr?: string; code?: number };
        stdout = error.stdout ?? '';
        stderr = error.stderr ?? '';
        exitCode = typeof error.code === 'number' ? error.code : 1;
      }
      await writeFile(
        join(mocked.root, id, `.command-${input.id}`),
        JSON.stringify({
          id: input.id,
          state: 'exited',
          stdout,
          stderr,
          exitCode,
          truncated: false,
        }),
      );
    }
    async readCommand(id: string, _operation: string, commandId: string) {
      return JSON.parse(await readFile(join(mocked.root, id, `.command-${commandId}`), 'utf8'));
    }
    async settleUnclaimedCommand(id: string, _operation: string, commandId: string) {
      const receipt = {
        id: commandId,
        state: 'cancelled',
        exitCode: null,
        stdout: '',
        stderr: '',
        truncated: false,
      };
      await writeFile(join(mocked.root, id, `.command-${commandId}`), JSON.stringify(receipt));
    }
    async cancelCommand() {}
  },
}));
vi.mock('@/lib/server/agent-runtime/agent-driver-model', () => ({
  resolveAgentDriverModel: async () => ({
    connection: { model: {}, resolution: { registryId: 'openai' } },
    // The large-reply replay fixtures below deliberately fit a 1M-window model.
    // Small-window compaction has separate boundary and projection regressions.
    piModel: {
      api: 'openai-completions',
      provider: 'openai',
      id: 'test-model',
      contextWindow: 1_000_000,
      maxTokens: 8192,
    },
    wireMaxOutputTokens: undefined,
    reservedOutputTokens: 8192,
  }),
}));
vi.mock('@/lib/server/agent-runtime/owner-scoped-documents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/agent-runtime/owner-scoped-documents')>()),
  getBackgroundDocumentStore: async () => ({}),
}));
vi.mock('@/lib/server/agent-runtime/event-notify-bus', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/server/agent-runtime/event-notify-bus')>();
  return {
    ...actual,
    notifyDurableAgentEvent: (...args: Parameters<typeof actual.notifyDurableAgentEvent>) =>
      mocked.liveNotifications ? actual.notifyDurableAgentEvent(...args) : Promise.resolve(),
    subscribeAgentEventWakeup: (...args: Parameters<typeof actual.subscribeAgentEventWakeup>) =>
      mocked.liveNotifications ? actual.subscribeAgentEventWakeup(...args) : () => {},
  };
});
vi.mock('@/lib/ai/llm', () => ({
  streamLLM: (
    options: { messages: ModelMessage[]; system?: string; tools?: Record<string, unknown> },
    _source?: string,
    thinking?: unknown,
  ) => {
    mocked.modelSystems.push(options.system);
    mocked.modelTools.push(Object.keys(options.tools ?? {}));
    mocked.modelThinking.push(thinking);
    mocked.modelRequests.push(structuredClone(options.messages));
    return {
      fullStream: (async function* () {
        mocked.modelCalls += 1;
        await mocked.beforeModelFrames?.();
        for (const part of mocked.responses.shift() ?? []) yield part;
      })(),
      usage: new Promise(() => {}),
    };
  },
}));
import { runSession, startAgentRunner, type RunContext } from '@/lib/server/agent-runtime/runner';
import { Session } from '@earendil-works/pi-agent-core';
import { AgentSessionEntryStorage } from '@/lib/server/agent-runtime/entry-tree-storage';
import { ensureOwnerMergeSchema } from '@/lib/persistence/owner-merges';
import { ensureRuntimeCommandSchema, hashRequest } from '@/lib/persistence/runtime-commands';
import { ensureSandboxEnvironmentSchema } from '@/lib/persistence/sandbox-environments';
import {
  learningReport,
  learningEvidence,
  generateLearningReport,
  recoverLearningReport,
} from '@/lib/server/pbl-v3/report';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import * as catalog from '@/lib/server/pbl-v3/catalog';
import { SandboxError } from '@/lib/sandbox/errors';
import { LearningStore } from '@/lib/server/pbl-v3/store';
import {
  createLearningLifecyclePass,
  maintainLearningEnvironments,
  maintainStudy,
} from '@/lib/server/pbl-v3/lifecycle';
import { pblArchiveFailureGraceMs, pblIdleTimeoutMs } from '@/lib/server/pbl-v3/lifecycle-config';
import {
  commandStudy,
  openStudy,
  resetStudy,
  learningView,
  digest,
  filesFingerprint,
  stageFor,
  stageKey,
  saveStudyCheckpoint,
  readFiles,
  projectFor,
} from '@/lib/server/pbl-v3/runtime';
import { studySnapshot } from '@/lib/server/pbl-v3/event-stream';
import { teachingRunnerConfig } from '@/lib/server/pbl-v3/runner-tools';
import { writeBase } from '@/lib/server/pbl-v3/file-edit';
import { baseSkill, stepSkill } from '@/lib/server/pbl-v3/base-skills';
import { touchEnvironment } from '@/lib/server/pbl-v3/environment';
import { recordLearningEvidence } from '@/lib/server/pbl-v3/evidence';
import { reportConversationMessages } from '@/lib/pbl/v3/report';
import { createThinkingTimingTracker } from '@/lib/server/pbl-v3/thinking-timing';
import { startOrchestration, stageOpened } from '@/lib/pbl/v3/domain/orchestration/transition';
import { SandboxService } from '@/lib/server/sandbox/service';
import { SandboxStore } from '@/lib/server/sandbox/store';
import {
  withLearningWorkspaceAccess,
  learningWorkspaceId,
} from '@/lib/server/sandbox/managed-workspace';
import { E2BCompatibleSandboxProvider } from '@/lib/server/sandbox/providers/e2b-compatible';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

const url = process.env.PG_CONTRACT_URL,
  schema = `pbl_v3_${randomUUID().replaceAll('-', '')}`;
let admin: Pool, pool: Pool, store: LearningStore, agents: PgAgentSessionStore;
const principal: OwnerPrincipal = {
  ownerId: 'learner-a',
  kind: 'user',
  assurance: 'verified',
  roles: new Set(),
};
const project = installedProject({ id: 'greeting-python', version: '1.0.0' });
// Other scenarios mutate the catalog project; deletion probes need an independent package.
const deletionPackageFixture = packageBuiltin(project);
let studyId: string;
/** One learner command against a study at its current revision. */
async function sendCommand(id: string, type: string, payload: Record<string, unknown> = {}) {
  const row = await store.get(id, principal.ownerId);
  return commandStudy(principal, id, {
    id: randomUUID(),
    revision: row.revision,
    type,
    ...payload,
  });
}
async function command(type: string, payload: Record<string, unknown> = {}) {
  return sendCommand(studyId, type, payload);
}
// These extra concurrency fixtures must not consume the shared suite's active capacity.
async function releasePreparationFixtures(ids: string[]) {
  const workspaces = new Set(ids.map(learningWorkspaceId));
  const environments = (await (await SandboxStore.open()).list(principal.ownerId)).filter((row) =>
    workspaces.has(row.workspace_id),
  );
  const service = await SandboxService.forOwner(principal);
  for (const row of environments)
    await withLearningWorkspaceAccess(
      {
        ownerId: principal.ownerId,
        workspaceId: row.workspace_id,
        environmentIds: () => [row.id],
        operations: ['destroy'],
      },
      () => service.destroy(row.id),
    );
}
async function unpreparedStudy(definition = project) {
  const row = await store.create(
    {
      ownerId: principal.ownerId,
      stageId: randomUUID(),
      sceneId: 'scene',
      projectId: definition.ref.id,
      version: definition.ref.version,
    },
    startOrchestration(definition.definition),
  );
  const send = async (type: string, payload: Record<string, unknown> = {}) =>
    sendCommand(row.id, type, {
      ...(type === 'chat' ? { text: 'Please start.' } : {}),
      ...payload,
    });
  return { id: row.id, send };
}
async function freshStudy(definition = project) {
  const study = await unpreparedStudy(definition);
  await study.send('prepare');
  return study;
}
type TeachingConfig = Awaited<ReturnType<typeof teachingRunnerConfig>>;
type ModelFrames = Array<Record<string, unknown>>;
const GREETING_PLAN = 'Use a formatted string to return the greeting.';
const GREETING_CODE = 'def greet(name):\n    return f"Hello, {name}!"\n';
/**
 * Tool names no role may be offered or told about. Progress is a fact the host records from a
 * delivered reply and the learner's own button; a model has no tool to report or register it.
 */
const RETIRED_PROGRESS_TOOLS = [
  'read_next_skill',
  'request_skill_review',
  'complete_stage',
  'request_learner_help',
  'respond_to_learner',
];
function modelFinish(finishReason: string) {
  return {
    type: 'finish',
    finishReason,
    totalUsage: {
      inputTokens: 1,
      outputTokens: 1,
      inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
      outputTokenDetails: { reasoningTokens: 0 },
      totalTokens: 2,
    },
  };
}
function textResponse(text: string): ModelFrames {
  return [{ type: 'text-delta', text }, modelFinish('stop')];
}
/** A provider reply that finishes normally without a word for the learner. */
function emptyResponse(): ModelFrames {
  return [modelFinish('stop')];
}
function toolResponse(calls: { name: string; input: Record<string, unknown> }[]): ModelFrames {
  return [
    ...calls.map((call) => ({
      type: 'tool-call',
      toolCallId: randomUUID(),
      toolName: call.name,
      input: call.input,
    })),
    modelFinish('tool-calls'),
  ];
}
/**
 * Runs the queued teaching turn of one role session through the real runner. The scripted
 * frames stand in for the provider; the claim, tools, reply and settlement are the product path.
 */
async function runTurn(
  sessionId: string,
  responses: ModelFrames[],
  afterClaim?: () => Promise<void>,
) {
  const meta = await agents.claimNextSession(`turn-${randomUUID().slice(0, 8)}`, process.pid, {
    sessionId,
    leaseTtlMs: 30000,
    maxAttempts: 5,
  });
  expect(meta).toBeTruthy();
  const first = mocked.modelRequests.length;
  // The scripted provider consumes its queue; the caller's script stays intact.
  mocked.responses = [...responses];
  let unused: number;
  try {
    await afterClaim?.();
    await runSession({ running: new Map(), shuttingDown: false }, meta!);
  } finally {
    unused = mocked.responses.length;
    mocked.responses = [];
  }
  return {
    sessionId,
    session: (await agents.getSession(sessionId))!,
    /** What the provider was sent, one entry per model request of this turn. */
    requests: mocked.modelRequests.slice(first),
    systems: mocked.modelSystems.slice(first),
    tools: mocked.modelTools.slice(first),
    thinking: mocked.modelThinking.slice(first),
    /** Scripted replies the runner never asked for. */
    unused,
  };
}
/** The learner enters the current step: the host wakes its role and the scripted tutor opens it. */
async function enterStep(id: string, responses: ModelFrames[]) {
  const { sessionId } = (await sendCommand(id, 'begin')) as { sessionId: string };
  return runTurn(sessionId, responses);
}
/** One learner message, answered by the scripted tutor. */
async function chatTurn(id: string, text: string, responses: ModelFrames[]) {
  const { sessionId } = (await sendCommand(id, 'chat', { text })) as { sessionId: string };
  return runTurn(sessionId, responses);
}
function readResponse(path: string) {
  return toolResponse([{ name: 'read_file', input: { path } }]);
}
/** The tool call a role makes to replace one project file with new text. */
async function writeCall(id: string, path: string, text: string) {
  const row = await store.get(id, principal.ownerId);
  const current = await (
    await SandboxService.forOwner(principal)
  ).readText(row.environment_id!, path);
  return { name: 'write_file', input: { path, text, expectedHash: digest(current) } };
}
/** What the host has recorded for the learner's current milestone. */
async function collectedFor(id: string) {
  const row = await store.get(id, principal.ownerId);
  return row.state.collected[row.state.position.milestoneId!]!;
}
/** Every recorded file change of one step, read straight from the evidence table. */
const recordedEdits = async (id: string, stageIndex: number) =>
  (
    await pool.query<{ actor: string; path: string; text: string }>(
      `SELECT actor, detail->>'path' AS path, detail->>'text' AS text FROM pbl_v3_evidence
       WHERE study_id=$1 AND kind='file-edit' AND milestone_id='greeting' AND stage_index=$2
       ORDER BY id`,
      [id, stageIndex],
    )
  ).rows;

async function orchestrationEvents(id: string) {
  return (
    await pool.query<{ event: { type: string } & Record<string, unknown> }>(
      'SELECT event FROM pbl_v3_events WHERE study_id=$1 ORDER BY sequence',
      [id],
    )
  ).rows.map((row) => row.event);
}
async function evidenceOf(id: string, kind: string) {
  return (
    await pool.query<{
      actor: string;
      stage_index: number;
      milestone_id: string;
      detail: Record<string, unknown>;
    }>(
      'SELECT actor,stage_index,milestone_id,detail FROM pbl_v3_evidence WHERE study_id=$1 AND kind=$2 ORDER BY id',
      [id, kind],
    )
  ).rows;
}
/** The text a role session's assistant frames carry, in order, as stored for replay. */
async function storedReplies(sessionId: string) {
  return (await agents.readEventsAfter(sessionId, 0, 1000)).flatMap((event) => {
    const message = (
      event.data as { message?: { role?: string; content?: { type: string; text?: string }[] } }
    ).message;
    if (event.type !== 'message_end' || message?.role !== 'assistant') return [];
    return [
      (message.content ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(''),
    ];
  });
}
/**
 * Takes the learner through the current step the way the product does and leaves it by the
 * exit button. The tutor opens a tutor-led step, writing its artifact first where the step has
 * one; a decision step gets its choices, a test step a collected run, a quiz its answers.
 */
async function passStep(id = studyId, artifact?: { path: string; text: string }) {
  const row = await store.get(id, principal.ownerId);
  const { definition } = projectFor(row);
  const stage = stageFor(row);
  const milestone = definition.milestones[row.state.position.milestoneIndex]!;
  if (stage.kind === 'mentor_say' && !stageOpened(row.state)) {
    const opened = await enterStep(id, [
      textResponse(`Tutor reply for step ${row.state.position.stageIndex + 1}.`),
    ]);
    expect(opened.session.status, opened.session.error).toBe('succeeded');
  } else if (stage.kind === 'produce' && !stageOpened(row.state)) {
    const file =
      artifact ??
      (stage.writes === 'plan'
        ? { path: 'PLAN.md', text: GREETING_PLAN }
        : { path: 'greeting.py', text: GREETING_CODE });
    const opened = await enterStep(id, [
      readResponse(file.path),
      toolResponse([await writeCall(id, file.path, file.text)]),
      ...(stage.compileBeforeReview
        ? [
            toolResponse([{ name: 'run_build', input: {} }]),
            toolResponse([{ name: 'collect_build', input: {} }]),
          ]
        : []),
      textResponse(`I wrote ${file.path}. Open it and have a look.`),
    ]);
    expect(opened.session.status, opened.session.error).toBe('succeeded');
    expect(opened.unused).toBe(0);
  } else if (stage.kind === 'dialogue') {
    const chosen = row.state.collected[milestone.id]!.decisions;
    for (const decisionId of milestone.decisions)
      if (!chosen.some((decision) => decision.id === decisionId))
        await sendCommand(id, 'decide', {
          decisionId,
          chosen: definition.decisions.find((decision) => decision.id === decisionId)!.options[0]!
            .id,
        });
  } else if (stage.kind === 'check' && stage.checker === 'tests') {
    await sendCommand(id, 'evaluate');
    await sendCommand(id, 'collect');
  } else if (stage.kind === 'check') {
    await sendCommand(id, 'quiz', { answers: milestone.quiz.map((question) => question.answer) });
  }
  return sendCommand(id, 'next');
}
/** Walks a study forward, step by step, until it stands at the given step of its milestone. */
async function advanceTo(id: string, stageIndex: number) {
  for (;;) {
    const { position, status } = (await store.get(id, principal.ownerId)).state;
    if (status === 'completed' || position.stageIndex >= stageIndex) return;
    await passStep(id);
  }
}
/** A fresh study whose teaching step its tutor has opened, so the learner may chat or leave. */
async function freshTeachingStudy() {
  const study = await freshStudy();
  const opened = await enterStep(study.id, [
    textResponse('A parameter receives a value; return hands one back to the caller.'),
  ]);
  expect(opened.session.status, opened.session.error).toBe('succeeded');
  return { ...study, sessionId: opened.sessionId };
}
/**
 * Claims the role's turn for a learner message and hands its tools to the test, without a
 * model. This probes one tool or one request view; it delivers no reply, so it opens no step.
 */
async function runTools(instruction: string, steps: (config: TeachingConfig) => Promise<void>) {
  const queued = (await command('chat', { text: instruction })) as { sessionId: string };
  const meta = await agents.claimNextSession('test-worker', process.pid, {
    sessionId: queued.sessionId,
    leaseTtlMs: 10000,
    maxAttempts: 5,
  });
  expect(meta).toBeTruthy();
  const config = await teachingRunnerConfig({
    sessionId: queued.sessionId,
    ownerId: principal.ownerId,
    workerId: 'test-worker',
    attempt: meta!.attempt,
    signal: new AbortController().signal,
  });
  expect(config.allowedToolNames.has('patch_stage')).toBe(false);
  await steps(config);
  // A run consumes its input before the model sees it; later runs must not pick it up again.
  const input = (await agents.listUserMessages(queued.sessionId)).at(-1)!;
  await agents.markUserMessageDelivered(queued.sessionId, 'test-worker', meta!.attempt, input.seq);
  await agents.finishSession(queued.sessionId, 'test-worker', {
    status: 'succeeded',
    expectedAttempt: meta!.attempt,
  });
}
function requestHostState(messages: readonly ModelMessage[]): string {
  const tail = messages.at(-1);
  expect(tail?.role).toBe('user');
  if (!tail || typeof tail.content !== 'string') throw new Error('Missing wire-only host state');
  expect(tail.content.startsWith(HOST_STATE_START + '\n')).toBe(true);
  expect(tail.content.endsWith('\n' + HOST_STATE_END)).toBe(true);
  return tail.content;
}
function retainedRequestMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  requestHostState(messages);
  return messages.slice(0, -1);
}
async function invoke(config: TeachingConfig, name: string, args: Record<string, unknown> = {}) {
  const tool = config.tools.find((t) => t.name === name)!;
  expect(tool).toBeDefined();
  return tool.execute(randomUUID(), args);
}
function assertInitialPlanPreload(
  config: Pick<TeachingConfig, 'preloadMessages'>,
  learnerText: string,
  planText: string,
) {
  const user = { role: 'user' as const, content: learnerText, timestamp: Date.now() };
  const model = { api: 'openai-completions' as const, provider: 'openai', id: 'test-model' };
  const frames = config.preloadMessages([user], model);
  expect(frames.map((frame) => frame.role)).toEqual(['assistant', 'toolResult']);
  const receipt = frames[1]!;
  if (receipt.role !== 'toolResult' || receipt.content[0]?.type !== 'text')
    throw new Error('Missing file read');
  expect(JSON.parse(receipt.content[0].text)).toMatchObject({
    path: 'PLAN.md',
    text: planText,
    hash: digest(planText),
  });
  expect(config.preloadMessages([user, ...frames], model)).toEqual([]);
}
describe.skipIf(!url)('PBL v3 teaching runtime with real PG', () => {
  beforeAll(async () => {
    mocked.root = await mkdtemp(join(tmpdir(), 'pbl-v3-test-'));
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 12 });
    mocked.pool = pool;
    await ensureOwnerMergeSchema(pool);
    await ensureDocumentSchema(pool);
    await ensureStageMetaSchema(pool);
    await ensureAssetSchema(pool);
    await ensurePBLProjectSchema(pool);
    await ensureSandboxEnvironmentSchema(pool);
    await ensureAgentSessionSchema(pool);
    agents = new PgAgentSessionStore(pool, {
      withTransaction: async (fn) => {
        const db = await pool.connect();
        try {
          await db.query('BEGIN');
          const result = await fn(db);
          await db.query('COMMIT');
          return result;
        } catch (e) {
          await db.query('ROLLBACK');
          throw e;
        } finally {
          db.release();
        }
      },
    });
    mocked.agents = agents;
    vi.stubEnv('DATABASE_URL', url!);
    vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
    store = await LearningStore.open();
    studyId = (
      await store.create(
        {
          ownerId: principal.ownerId,
          stageId: 'classroom',
          sceneId: 'scene',
          projectId: project.ref.id,
          version: project.ref.version,
        },
        startOrchestration(project.definition),
      )
    ).id;
  }, 30000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pool) await pool.end();
    if (admin) {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
    if (mocked.root) await rm(mocked.root, { recursive: true, force: true });
  });
  it('persists learner-wide V3 guide viewing without changing any project progress', async () => {
    const study = await freshStudy();
    const other = await freshStudy();
    const read = async () =>
      (await pool.query('SELECT * FROM pbl_v3_studies WHERE id=$1', [study.id])).rows[0];
    const before = await read();
    expect((await learningView(principal, study.id)).onboardingCompleted).toBe(false);
    await expect(store.completeOnboarding(study.id, 'another-owner')).rejects.toMatchObject({
      code: 'SANDBOX_NOT_FOUND',
    });
    expect((await read()).onboarding_completed_at).toBeNull();
    await store.completeOnboarding(study.id, principal.ownerId);
    const after = await read();
    expect(after.onboarding_completed_at).toBeInstanceOf(Date);
    expect({ ...after, onboarding_completed_at: null }).toEqual(before);
    expect((await learningView(principal, study.id)).onboardingCompleted).toBe(true);
    await store.completeOnboarding(study.id, principal.ownerId);
    expect((await read()).onboarding_completed_at).toEqual(after.onboarding_completed_at);
    expect((await store.get(other.id, principal.ownerId)).onboarding_completed_at).toBeNull();
    expect((await learningView(principal, other.id)).onboardingCompleted).toBe(true);
    expect(await store.hasSeenOnboarding('another-owner')).toBe(false);
    const later = await freshStudy();
    expect((await learningView(principal, later.id)).onboardingCompleted).toBe(true);
  });

  it.each(['bootstrap', 'stage', 'completed', 'reset', 'discard', 'chat', 'event'] as const)(
    'derives prior learner-wide V3 progress from %s without counting mere preparation/opening',
    async (kind) => {
      const study = await freshStudy();
      const ownerId = `guide-${randomUUID()}`;
      try {
        if (kind === 'bootstrap' || kind === 'chat')
          await study.send(kind === 'chat' ? 'chat' : 'begin');
        if (kind === 'stage')
          await pool.query(
            "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{position,stageIndex}','1') WHERE id=$1",
            [study.id],
          );
        if (kind === 'completed')
          await pool.query(
            "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{status}','\"completed\"') WHERE id=$1",
            [study.id],
          );
        if (kind === 'reset')
          await pool.query('UPDATE pbl_v3_studies SET environment_recovery=$2 WHERE id=$1', [
            study.id,
            { progressReset: true },
          ]);
        if (kind === 'discard')
          await pool.query('UPDATE pbl_v3_studies SET archive_discard=$2 WHERE id=$1', [
            study.id,
            { at: new Date().toISOString() },
          ]);
        if (kind === 'event') {
          const row = await store.get(study.id, principal.ownerId);
          await store.transaction((db) =>
            store.commit(db, row, {
              state: { ...row.state, lastSequence: row.state.lastSequence + 1 },
              events: [{ type: 'teaching.completed', milestoneId: 'greeting' }],
            }),
          );
        }
        await pool.query('UPDATE pbl_v3_studies SET owner_id=$2 WHERE id=$1', [study.id, ownerId]);
        expect(await store.hasSeenOnboarding(ownerId)).toBe(kind !== 'bootstrap');
        expect(await store.hasSeenOnboarding(`unrelated-${ownerId}`)).toBe(false);
      } finally {
        await releasePreparationFixtures([study.id]);
      }
    },
  );

  it.each(['save', 'run', 'terminal'] as const)(
    'counts a learner’s first-stage %s as prior V3 use without requiring a stage advance',
    async (action) => {
      const first = project.definition.milestones[0]!.stages[0]!;
      if (first.kind !== 'mentor_say') throw new Error('Expected the initial teaching stage.');
      const previous = first.studentActions;
      onTestFinished(() => {
        first.studentActions = previous;
      });
      first.studentActions = [...previous, 'edit'];
      // Seven-step order does not forbid an editable teaching stage.
      projectSchema.parse(project.definition);
      const owner = { ...principal, ownerId: `guide-workspace-${randomUUID()}` };
      const study = await store.create(
        {
          ownerId: owner.ownerId,
          stageId: randomUUID(),
          sceneId: 'scene',
          projectId: project.ref.id,
          version: project.ref.version,
        },
        startOrchestration(project.definition),
      );
      let environmentId: string | null = null;
      onTestFinished(async () => {
        if (!environmentId) return;
        try {
          await workbenchCommand(owner, study.id, {
            id: randomUUID(),
            revision: (await store.get(study.id, owner.ownerId)).revision,
            environmentId,
            action: 'stop',
          });
        } finally {
          await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
            environmentId,
          ]);
        }
      });
      const send = async (type: string, payload: Record<string, unknown> = {}) =>
        commandStudy(owner, study.id, {
          id: randomUUID(),
          revision: (await store.get(study.id, owner.ownerId)).revision,
          type,
          ...payload,
        });
      await send('prepare');
      const before = await store.get(study.id, owner.ownerId);
      environmentId = before.environment_id;
      expect((await learningView(owner, study.id)).onboardingCompleted).toBe(false);
      await recordLearningEvidence(pool, before, 'discussion', 'file-edit', {
        path: 'greeting.py',
      });
      expect(await store.hasSeenOnboarding(owner.ownerId)).toBe(false);
      if (action === 'save') {
        const text = await (
          await SandboxService.forOwner(owner)
        ).readText(environmentId!, 'greeting.py');
        await send('save', {
          path: 'greeting.py',
          text: text + '\n# learner edit',
          expectedHash: digest(text),
        });
      } else {
        const work = await workbenchView(owner, study.id);
        expect(work.canRun).toBe(true);
        await workbenchCommand(owner, study.id, {
          id: randomUUID(),
          revision: work.revision,
          environmentId: work.environmentId,
          epoch: work.epoch,
          action,
          text: 'printf learner-work',
        });
      }
      const after = await store.get(study.id, owner.ownerId);
      expect(after.state.position).toEqual(before.state.position);
      expect(after.state.lastSequence).toBe(before.state.lastSequence);
      expect(after.onboarding_completed_at).toBeNull();
      expect(
        (
          await pool.query(
            "SELECT kind FROM pbl_v3_evidence WHERE study_id=$1 AND actor='learner'",
            [study.id],
          )
        ).rows,
      ).toEqual([{ kind: action === 'save' ? 'file-edit' : 'workspace-run' }]);
      expect(await store.hasSeenOnboarding(owner.ownerId)).toBe(true);
      expect((await learningView(owner, study.id)).onboardingCompleted).toBe(true);
      expect(await store.hasSeenOnboarding(`unrelated-${owner.ownerId}`)).toBe(false);
    },
  );

  it('retains response language across role boundaries without sharing dialogue or recording progress', async () => {
    const study = await freshStudy();
    onTestFinished(() => releasePreparationFixtures([study.id]));
    const first = await chatTurn(study.id, '请用中文讲解这个项目。', [
      toolResponse([
        { name: 'set_response_language', input: { locale: 'zh-CN', source: 'explicit' } },
      ]),
      textResponse('好的，后续使用中文。'),
    ]);
    expect(first.session.status, first.session.error).toBe('succeeded');
    // The preference is live for the very next request of the same turn.
    expect(requestHostState(first.requests[1]!)).toContain(
      '"responseLanguage":{"locale":"zh-CN","source":"explicit"}',
    );
    const before = await store.get(study.id, principal.ownerId);
    expect(before.state.position.stageIndex).toBe(0);
    expect(before.state.collected.greeting!.teachingCompleted).not.toBe(true);
    const original = studyId;
    studyId = study.id;
    try {
      await runTools('OK', async (config) => {
        expect(config.systemPrompt).toContain(
          '"responseLanguage":{"locale":"zh-CN","source":"explicit"}',
        );
        await expect(
          invoke(config, 'set_response_language', { locale: 'en-US', source: 'conversation' }),
        ).rejects.toThrow('explicit');
      });
      await runTools('Switch to English please.', async (config) => {
        await invoke(config, 'set_response_language', { locale: 'en-US', source: 'explicit' });
      });
      expect(
        (await evidenceOf(study.id, 'response-language')).map((entry) => entry.detail),
      ).toEqual([
        { locale: 'zh-CN', source: 'explicit' },
        { locale: 'en-US', source: 'explicit' },
      ]);
      // A different role receives the preference through study metadata alone.
      await study.send('next');
      expect((await store.get(study.id, principal.ownerId)).state.position.stageIndex).toBe(1);
      await runTools('Discuss the offered choice.', async (config) => {
        expect(config.systemPrompt).toContain(
          '"responseLanguage":{"locale":"en-US","source":"explicit"}',
        );
        expect(config.systemPrompt).not.toContain('请用中文讲解这个项目。');
      });
    } finally {
      studyId = original;
    }
  });

  it.each([
    {
      collision: false,
      labels: { responseLabel: 'What should the rule do?', rationaleLabel: 'Why this rule?' },
    },
    { collision: true, labels: {} },
  ])(
    'persists literal text decisions through summaries and reports (option collision: $collision)',
    async ({ collision, labels }) => {
      const bundle = packageBuiltin(project);
      const descriptor: ProjectDescriptor = JSON.parse(bundle.files['project.json']);
      descriptor.id = descriptor.definition.id = `open-response-${randomUUID()}`;
      const decision = descriptor.definition.decisions[0]!;
      decision.responseType = 'text';
      decision.requiresRationale = true;
      Object.assign(decision, labels);
      if (!collision) decision.options = [];
      bundle.files['project.json'] = JSON.stringify(descriptor);
      const ref = await installProjectPackage(
        principal.ownerId,
        indexProjectFiles(descriptor.id, descriptor.version, bundle.files),
      );
      const stageId = randomUUID();
      const documents = new PgDocumentStore<
        import('@/lib/types/stage').Scene,
        import('@/lib/types/stage').Stage
      >(pool, { withTransaction: (fn) => store.transaction(fn), trackAssetReferences: true });
      await documents.saveDocument({
        stage: { id: stageId, name: 'Decision response fixture', createdAt: 1, updatedAt: 1 },
        scenes: [
          {
            id: 'response',
            stageId,
            type: 'pbl',
            title: 'Project',
            order: 0,
            content: { type: 'pbl', projectV3: ref },
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      });
      await claimStageMeta(pool, stageId, principal.ownerId);
      // Seed the decision step; this is response persistence coverage, not a teaching journey.
      const initial = startOrchestration(descriptor.definition);
      initial.state.position.stageIndex = 1;
      const row = await store.create(
        {
          ownerId: principal.ownerId,
          stageId,
          sceneId: 'response',
          projectId: ref.id,
          version: ref.version,
          projectRef: ref,
        },
        initial,
      );
      const send = async (type: string, extra: Record<string, unknown> = {}) =>
        commandStudy(principal, row.id, {
          id: randomUUID(),
          revision: (await store.get(row.id, principal.ownerId)).revision,
          type,
          ...extra,
        });
      await send('prepare');
      const original = await store.get(row.id, principal.ownerId);
      const counts = async () =>
        (
          await pool.query(
            `SELECT
          (SELECT count(*)::int FROM pbl_v3_commands WHERE study_id=$1) AS commands,
          (SELECT count(*)::int FROM pbl_v3_events WHERE study_id=$1) AS events`,
            [row.id],
          )
        ).rows[0];
      const beforeCounts = await counts();
      for (const response of [
        { chosen: 'x'.repeat(DECISION_RESPONSE_MAX_LENGTH + 1), rationale: 'Reason' },
        { chosen: 'Rule', rationale: 'x'.repeat(DECISION_RESPONSE_MAX_LENGTH + 1) },
        { chosen: '学'.repeat(40_000), rationale: '学'.repeat(40_000) },
        ...['bad\0text', '\uD800', '\uDC00'].flatMap((value) => [
          { chosen: value, rationale: 'Reason' },
          { chosen: 'Rule', rationale: value },
        ]),
      ]) {
        // Each payload fits the route cap: enforce field and combined response limits independently.
        expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(256_000);
        await expect(
          send('decide', { decisionId: decision.id, ...response }),
        ).rejects.toMatchObject({ status: 400 });
        const unchanged = await store.get(row.id, principal.ownerId);
        expect(unchanged.state).toEqual(original.state);
        expect(unchanged.revision).toBe(original.revision);
        expect(unchanged.last_used_at).toEqual(original.last_used_at);
        expect(await counts()).toEqual(beforeCounts);
      }
      await expect(
        send('decide', { decisionId: decision.id, chosen: 'My rule', rationale: '  ' }),
      ).rejects.toMatchObject({ status: 400 });
      expect(
        (await store.get(row.id, principal.ownerId)).state.collected.greeting!.decisions,
      ).toEqual([]);
      const chosen = collision
        ? decision.options[0]!.id
        : 'If the requested item exists, remove it.\nOtherwise keep the collection unchanged.';
      const rationale = 'Avoid changing an unrelated item.';
      const request = {
        id: randomUUID(),
        revision: original.revision,
        type: 'decide',
        decisionId: decision.id,
        chosen,
        rationale,
      };
      // A refused attempt may record activity but must not alter the progress revision.
      request.revision = (await store.get(row.id, principal.ownerId)).revision;
      await commandStudy(principal, row.id, request);
      await commandStudy(principal, row.id, request);
      let current = await store.get(row.id, principal.ownerId);
      expect(current.state.collected.greeting!.decisions).toEqual([
        { id: decision.id, chosen, rationale, revision: 0 },
      ]);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM pbl_v3_events WHERE study_id=$1 AND event->>'type'='decision.recorded'",
            [row.id],
          )
        ).rows[0].n,
      ).toBe(1);
      const reopened = await openStudy(principal, stageId, 'response');
      expect(reopened.id).toBe(row.id);
      const view = await learningView(principal, reopened.id);
      expect(view.decisions[0]).toEqual({
        id: decision.id,
        prompt: decision.decisionPrompt,
        responseType: 'text',
        requiresRationale: true,
        ...labels,
        options: decision.options.map(({ id, label }) => ({ id, label })),
      });
      await send('decide', {
        decisionId: decision.id,
        chosen,
        rationale: 'A revised explanation.',
      });
      const longAnswer = 'ANSWER ' + '学'.repeat(12_000);
      const longReason = 'REASON ' + '理'.repeat(12_000);
      expect(
        Buffer.byteLength(JSON.stringify({ chosen: longAnswer, rationale: longReason })),
      ).toBeGreaterThan(32_768);
      if (!collision)
        await send('decide', {
          decisionId: decision.id,
          chosen: longAnswer,
          rationale: longReason,
        });
      current = await store.get(row.id, principal.ownerId);
      current.state.position.stageIndex = 2;
      await store.transaction((db) =>
        store.commit(db, current, { state: current.state, events: [] }),
      );
      expect((await learningView(principal, row.id)).decisionSummary![0]).toMatchObject({
        choice: collision ? chosen : longAnswer,
        rationale: collision ? 'A revised explanation.' : longReason,
      });
      current = await store.get(row.id, principal.ownerId);
      current.state.status = 'completed';
      await store.transaction((db) =>
        store.commit(db, current, { state: current.state, events: [] }),
      );
      const { learningReport } = await import('@/lib/server/pbl-v3/report');
      const report = await learningReport(principal, row.id);
      expect(
        report.evidence.some((e) => e.detail.includes(chosen) && e.detail.includes(rationale)),
      ).toBe(true);
      if (collision)
        expect(
          report.evidence
            .filter((e) => e.kind === 'decision.recorded')
            .every((e) => !e.detail.includes(decision.options[0]!.label)),
        ).toBe(true);
      expect(report.facts!.decisionChanges).toBe(collision ? 1 : 2);
      if (!collision) {
        const retained = report.evidence.find((e) => e.learnerText?.answer.startsWith('ANSWER'))!;
        expect(retained.learnerText?.rationale).toMatch(/^REASON/);
        expect(retained.detail).toContain('REASON');
        expect(retained.truncated).toBe(true);
        expect(report.truncated).toBe(true);
        expect(retained.learnerText!.answer.length).toBeLessThanOrEqual(4000);
        expect(
          (await store.get(row.id, principal.ownerId)).state.collected.greeting!.decisions[0],
        ).toMatchObject({ chosen: longAnswer, rationale: longReason });
      }
      await releasePreparationFixtures([row.id]);
    },
  );

  it('retains a bounded excerpt of a valid long learner message instead of dropping its record', async () => {
    const study = await freshStudy();
    onTestFinished(() => releasePreparationFixtures([study.id]));
    const started = (await study.send('begin')) as { sessionId: string };
    const text = 'LEARNER ' + '学'.repeat(20_000);
    await agents.appendControlEvent(started.sessionId, {
      ts: Date.now(),
      type: 'user_message',
      data: { text, pblOpening: false },
    });
    await pool.query("UPDATE agent_sessions SET status='succeeded' WHERE id=$1", [
      started.sessionId,
    ]);
    const { learningEvidence } = await import('@/lib/server/pbl-v3/report');
    const report = await learningEvidence(principal, study.id);
    const message = report.conversations
      .flatMap((c) => c.messages)
      .find((m) => m.text.startsWith('LEARNER'))!;
    expect(message.text.length).toBeLessThanOrEqual(12_000);
    expect(message.role).toBe('user');
    expect(report.truncated).toBe(true);
    expect(
      (await agents.readEventsAfter(started.sessionId, 0, 100)).some(
        (e) => e.type === 'user_message' && (e.data as { text?: string }).text === text,
      ),
    ).toBe(true);
    await agents.softDeleteSession(started.sessionId, principal.ownerId);
  });

  it('reserves answer and rationale excerpts for every retained decision revision within the evidence budget', async () => {
    const study = await freshStudy();
    onTestFinished(() => releasePreparationFixtures([study.id]));
    const row = await store.get(study.id, principal.ownerId);
    const revisions = 18;
    for (let i = 1; i <= revisions; i++)
      await pool.query('INSERT INTO pbl_v3_events(study_id,sequence,event) VALUES($1,$2,$3)', [
        study.id,
        row.state.lastSequence + i,
        JSON.stringify({
          type: 'decision.recorded',
          milestoneId: 'greeting',
          decisionId: 'format',
          chosen: `ANSWER-${i} ` + '🧠'.repeat(8000),
          rationale: `REASON-${i} ` + '🧠'.repeat(8000),
          revision: i - 1,
        }),
      ]);
    await pool.query(
      "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{lastSequence}',to_jsonb($2::int)) WHERE id=$1",
      [study.id, row.state.lastSequence + revisions],
    );
    const { learningEvidence } = await import('@/lib/server/pbl-v3/report');
    const evidence = (await learningEvidence(principal, study.id)).evidence;
    const decisions = evidence.filter((e) => e.kind === 'decision.recorded');
    expect(decisions).toHaveLength(revisions);
    for (let i = 1; i <= revisions; i++) {
      const retained = decisions.find((e) => e.sequence === row.state.lastSequence + i)!;
      expect(retained.learnerText!.answer).toContain(`ANSWER-${i}`);
      expect(retained.learnerText!.rationale).toContain(`REASON-${i}`);
      expect(retained.detail).toContain(`REASON-${i}`);
      expect(retained.decisionContext?.question).toBeTruthy();
      expect(retained.decisionContext?.answerLabel).toContain(`ANSWER-${i}`);
      expect(retained.truncated).toBe(true);
      for (const text of [
        retained.detail,
        retained.learnerText!.answer,
        retained.learnerText!.rationale!,
      ])
        expect(text.isWellFormed()).toBe(true);
    }
    expect(
      evidence.reduce(
        (n, e) =>
          n +
          e.detail.length +
          (e.learnerText?.answer.length ?? 0) +
          (e.learnerText?.rationale?.length ?? 0) +
          (e.decisionContext?.question.length ?? 0) +
          (e.decisionContext?.answerLabel.length ?? 0),
        0,
      ),
    ).toBeLessThanOrEqual(80_000);
  });

  it('leaves study admission available for unrelated interaction during slow maintenance archives', async () => {
    const previousMax = pool.options.max;
    pool.options.max = 10; // The production pool's default admits two study operations.
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Set<string>();
    let scanning: Promise<void> | undefined;
    let maintaining: ReturnType<typeof maintainStudy> | undefined;
    const originalExport = E2BCompatibleSandboxProvider.prototype.exportWorkspace;
    const archive = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace');
    try {
      const first = await freshStudy(),
        second = await freshStudy(),
        interactive = await freshStudy();
      const interactiveEnvironment = (await store.get(interactive.id, principal.ownerId))
        .environment_id!;
      const environments = new Set([
        (await store.get(first.id, principal.ownerId)).environment_id!,
        (await store.get(second.id, principal.ownerId)).environment_id!,
      ]);
      await ageStudy(first.id);
      await ageStudy(second.id);
      archive.mockImplementation(async function* (this: E2BCompatibleSandboxProvider, ...args) {
        if (environments.has(args[0])) {
          started.add(args[0]);
          entered();
          await gate;
        }
        yield* originalExport.apply(this, args);
      });
      const renewals = mocked.renewals.length;
      // Establish the slow archive before scanning. A scan may legitimately defer every
      // archive when a lightweight recent-study renewal wins the maintenance slot.
      maintaining = maintainStudy(store, first.id, principal.ownerId);
      await Promise.race([
        ready,
        maintaining.then(() => {
          throw new Error('Maintenance completed before entering the archive.');
        }),
      ]);
      scanning = maintainLearningEnvironments();
      await expect(
        store.waitForExclusive(interactive.id, () =>
          store.recordActivity(interactive.id, principal.ownerId),
        ),
      ).resolves.toMatchObject({ id: interactive.id });
      // Finish this environment's lightweight renewal before competing for its mutation lock.
      // The unrelated archive remains blocked below, so admission isolation is still exercised.
      await scanning;
      await expect(interactive.send('checkpoint')).resolves.toBeDefined();
      expect(mocked.renewals.slice(renewals)).toContain(interactiveEnvironment);
      expect(started.size).toBe(1);
      release();
      await maintaining;
      // Scans are best-effort: two workers compete for one maintenance slot, and
      // UPDATE ... RETURNING does not guarantee which candidate wins. Once the
      // held archive has released admission, retry the deferred study directly
      // instead of assuming it must win one of a fixed number of global scans.
      await maintainStudy(store, second.id, principal.ownerId);
      expect(started.size).toBe(2);
    } finally {
      release();
      try {
        await Promise.allSettled([maintaining, scanning]);
      } finally {
        archive.mockRestore();
        pool.options.max = previousMax;
      }
    }
  }, 15000);

  it.each([
    ['reading', true],
    ['agent', true],
    // Recent completion keeps only the deferred lease; it never moves the idle clock.
    ['completed-agent', true],
    ['running-command', true],
    ['completed-command', true],
    ['old-completed-agent', false],
    ['overdue-command', false],
    ['idle', false],
    ['expired-failure', false],
    ['discard-intent', false],
    ['queued-dirty', true],
    ['queued-clean', true],
  ] as const)('keeps deferred %s work leased only while protected', async (kind, renewed) => {
    const fresh = await freshStudy();
    const row = await store.get(fresh.id, principal.ownerId);
    if (kind === 'agent' || kind.endsWith('completed-agent')) {
      const queued = (await fresh.send('chat')) as { sessionId: string };
      if (kind.endsWith('completed-agent'))
        await pool.query(
          `UPDATE agent_sessions SET status='succeeded',
           updated_at=clock_timestamp()-($2::double precision*interval '1 millisecond') WHERE id=$1`,
          [queued.sessionId, kind === 'old-completed-agent' ? pblIdleTimeoutMs() + 60_000 : 0],
        );
    }
    if (kind.endsWith('command'))
      await pool.query(
        `INSERT INTO sandbox_commands(environment_id,id,request_fingerprint,result_json,created_at)
         VALUES($1,$2,'fixture',$3,$4)`,
        [
          row.environment_id,
          randomUUID(),
          JSON.stringify({ state: kind === 'completed-command' ? 'exited' : 'running' }),
          new Date(Date.now() - (kind === 'overdue-command' ? 20 * 60_000 : 60_000)),
        ],
      );
    if (!['reading', 'agent', 'discard-intent'].includes(kind)) await ageStudy(fresh.id);
    if (kind.startsWith('queued-'))
      await pool.query(
        "UPDATE pbl_v3_studies SET last_used_at=now()-interval '6 minutes',workspace_dirty_at=CASE WHEN $2 THEN now()-interval '2 minutes' ELSE NULL END WHERE id=$1",
        [fresh.id, kind === 'queued-dirty'],
      );
    if (kind === 'expired-failure')
      await store.recordCheckpointFailure(await store.get(fresh.id, principal.ownerId), {
        environmentId: row.environment_id!,
        reason: 'unavailable',
        stage: 'archive',
        retryable: true,
        dirtyAt: null,
        firstIdleFailureAt: new Date(Date.now() - 20 * 60_000).toISOString(),
      });
    if (kind === 'discard-intent')
      await store.recordArchiveDiscard(row, {
        environmentId: row.environment_id!,
        at: new Date().toISOString(),
        checkpointRevision: 0,
        checkpointAt: null,
        reason: 'unavailable',
      });
    const previousMax = pool.options.max;
    pool.options.max = 10;
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = store.exclusive(
      randomUUID(),
      async () => {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      'maintenance',
    );
    try {
      await ready;
      const renewals = mocked.renewals.length;
      const before = await store.get(fresh.id, principal.ownerId);
      const maintenance = maintainStudy(new LearningStore(pool), fresh.id, principal.ownerId);
      if (kind === 'agent' || kind === 'discard-intent') await maintenance;
      else await expect(maintenance).rejects.toMatchObject({ code: 'PBL_BUSY' });
      expect(mocked.renewals.slice(renewals).includes(row.environment_id!)).toBe(renewed);
      const after = await store.get(fresh.id, principal.ownerId);
      expect(after.revision).toBe(before.revision);
      expect(after.last_used_at).toEqual(before.last_used_at);
    } finally {
      release();
      await held;
      pool.options.max = previousMax;
    }
  });
  it('retains the study admission result when its fallback renewal finds the environment locked', async () => {
    const fresh = await freshStudy();
    onTestFinished(() => releasePreparationFixtures([fresh.id]));
    const before = await store.get(fresh.id, principal.ownerId);
    const sandbox = await SandboxStore.open();
    const maintain = () => maintainStudy(store, fresh.id, principal.ownerId);
    const previousMax = pool.options.max;
    try {
      // One occupied maintenance slot prevents even a different study from starting.
      pool.options.max = 10;
      await store.exclusive(
        randomUUID(),
        async () => {
          await sandbox.exclusive(before.environment_id!, async () => {
            await expect(maintain()).rejects.toMatchObject({
              code: 'PBL_BUSY',
              status: 429,
              reason: 'STUDY_BUSY',
            });
          });
          const unavailable = Object.assign(new Error('Provider renewal failed.'), { status: 429 });
          const renew = vi
            .spyOn(E2BCompatibleSandboxProvider.prototype, 'renew')
            .mockRejectedValueOnce(unavailable);
          try {
            await expect(maintain()).rejects.toBe(unavailable);
          } finally {
            renew.mockRestore();
          }
        },
        'maintenance',
      );
      // With a slot free, contention on this study and its environment is entirely shared.
      pool.options.max = 12;
      await store.exclusive(fresh.id, () =>
        sandbox.exclusive(before.environment_id!, async () => {
          await expect(maintain()).rejects.toMatchObject({
            code: 'SANDBOX_CONFLICT',
            status: 409,
            reason: 'ENVIRONMENT_BUSY',
          });
        }),
      );
      expect(await store.get(fresh.id, principal.ownerId)).toMatchObject({
        environment_checked_at: null,
        last_used_at: before.last_used_at,
        lifecycle_error: null,
      });
    } finally {
      pool.options.max = previousMax;
    }
  });

  // Placed after the learner-wide onboarding cases above, which need this learner to have made
  // no progress yet.
  describe('four-stage learner journey', () => {
    it('opens the next role in the requested response language when the interface uses another locale', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await enterStep(study.id, [textResponse('Choose a greeting format.')]);
      const preference = await chatTurn(study.id, 'Please reply in English.', [
        toolResponse([
          { name: 'set_response_language', input: { locale: 'en-US', source: 'explicit' } },
        ]),
        textResponse('I will use English.'),
      ]);
      expect(preference.session.status, preference.session.error).toBe('succeeded');
      await study.send('decide', {
        decisionId: 'format',
        chosen: 'format',
        rationale: 'Readable.',
      });
      await study.send('next');
      const { sessionId } = (await study.send('begin', { uiLocale: 'zh-CN' })) as {
        sessionId: string;
      };
      const planner = await runTurn(sessionId, [
        readResponse('PLAN.md'),
        toolResponse([await writeCall(study.id, 'PLAN.md', GREETING_PLAN)]),
        textResponse('The plan is ready.'),
      ]);
      expect(planner.session.status, planner.session.error).toBe('succeeded');
      const entry = retainedRequestMessages(planner.requests[0]!).at(-1);
      expect(entry?.role).toBe('user');
      expect(JSON.parse(String(entry?.content))).toMatchObject({
        hostEvent: 'host_step_entry',
        responseLocale: 'en-US',
      });
    });

    it('projects the coder opening and its retry in the response locale while preserving an identical learner message', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await enterStep(study.id, [textResponse('Choose a greeting format.')]);
      await study.send('decide', {
        decisionId: 'format',
        chosen: 'format',
        rationale: 'Readable.',
      });
      await study.send('next');
      await enterStep(study.id, [
        readResponse('PLAN.md'),
        toolResponse([await writeCall(study.id, 'PLAN.md', GREETING_PLAN)]),
        textResponse('The plan is ready.'),
      ]);
      await study.send('next', { expectedHash: digest(GREETING_PLAN) });

      const { sessionId } = (await study.send('begin', { uiLocale: 'zh-CN' })) as {
        sessionId: string;
      };
      const inputs = await agents.listUserMessages(sessionId);
      expect(inputs).toHaveLength(1);
      const wakeup = inputs[0]!.text;
      expect(wakeup).toContain('System stage entry:');
      const first = await runTurn(sessionId, [
        [{ type: 'error', error: new Error('Unavailable') }],
      ]);
      expect(first.session.status).toBe('failed');
      await study.send('retry', { uiLocale: 'ja-JP' });
      const retried = await runTurn(sessionId, [
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', GREETING_CODE)]),
        textResponse('The greeting is ready.'),
      ]);
      expect(retried.session.status, retried.session.error).toBe('succeeded');
      expect(await agents.listUserMessages(sessionId)).toEqual(inputs);
      for (const [turn, locale] of [
        [first, 'zh-CN'],
        [retried, 'ja-JP'],
      ] as const) {
        expect(turn.requests.length).toBeGreaterThan(0);
        for (const request of turn.requests) {
          expect(requestHostState(request)).toContain(
            `Use ${locale} for every learner-facing sentence`,
          );
          const user = retainedRequestMessages(request).findLast(
            (message) => message.role === 'user',
          );
          expect(typeof user?.content).toBe('string');
          expect(JSON.parse(String(user!.content))).toMatchObject({
            hostEvent: 'host_step_entry',
            responseLocale: locale,
          });
        }
      }

      const followup = await chatTurn(study.id, wakeup, [
        textResponse('That is the step introduction.'),
      ]);
      expect(followup.session.status, followup.session.error).toBe('succeeded');
      expect(requestHostState(followup.requests[0]!)).not.toContain(
        'for every learner-facing sentence',
      );
      expect(retainedRequestMessages(followup.requests[0]!).at(-1)).toEqual({
        role: 'user',
        content: wakeup,
      });
    });

    it('offers a guided start once and binds optional learning paths to one reply and task revision', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const view = () => learningView(principal, study.id);
      const shown = async () => conversationSuggestions(await view(), 'Guide me');
      const opening = await enterStep(study.id, [
        textResponse('You can decide or explore the concept.'),
      ]);
      expect(opening.tools[0]).not.toContain('cue_user');
      expect(requestHostState(opening.requests[0]!)).not.toContain(
        'deliver the options with cue_user',
      );
      expect(await shown()).toMatchObject({ labels: ['Guide me'] });

      // Plain answers and questions asking for the learner's own reasoning stay as conversation.
      await chatTurn(study.id, 'What does return do?', [
        textResponse('It sends a value back to the caller.'),
      ]);
      expect(await shown()).toBeNull();
      await chatTurn(study.id, 'Can I explain my idea first?', [
        textResponse('Yes. Why would that greeting format suit the caller?'),
      ]);
      expect(await shown()).toBeNull();

      const stream = vi.spyOn(await import('@/lib/ai/llm'), 'streamLLM');
      onTestFinished(() => stream.mockRestore());
      const options = ['Trace an example', 'Compare two cases'];
      const followup = await chatTurn(study.id, 'Let me choose how to learn this.', [
        [
          { type: 'text-delta', text: 'Let us look at how a caller uses the return value.' },
          ...toolResponse([{ name: 'cue_user', input: { options } }]),
        ],
      ]);
      expect(followup.session.status, followup.session.error).toBe('succeeded');
      expect(followup.tools[0]).toContain('cue_user');
      expect(requestHostState(followup.requests[0]!)).toContain(
        'deliver the options with cue_user',
      );
      const request = stream.mock.calls[0]![0];
      expect(request.toolChoice).toBe('auto');
      expect(request.tools?.cue_user?.description).toContain(
        'then call this tool as the final action',
      );
      expect(request.tools?.cue_user?.description).toContain(
        'For a direct question without a learning-path choice, simply answer.',
      );
      expect(request.system).not.toContain('No tool reports progress or ends a turn.');
      expect(followup.requests).toHaveLength(1);
      const current = await view();
      expect(conversationSuggestions(current, 'Guide me')).toMatchObject({ labels: options });
      expect(
        conversationSuggestions(
          {
            ...current,
            conversation: current.conversation!.filter((entry) => entry.speaker !== 'user'),
          },
          'Guide me',
        ),
      ).toMatchObject({ labels: options });

      await study.send('decide', {
        decisionId: 'format',
        chosen: current.decisions[0]!.options[0]!.id,
        rationale: 'Easier to read.',
      });
      expect(await shown()).toBeNull();
      const next = await chatTurn(study.id, 'Could we compare the two cases?', [
        toolResponse([{ name: 'cue_user', input: { options } }]),
        textResponse('They return different strings.'),
      ]);
      expect(next.session.status, next.session.error).toBe('succeeded');
      expect((await view()).suggestionTurn?.kind).toBe('follow-up');
      expect(next.requests).toHaveLength(2);
      expect(await shown()).toBeNull(); // A tool-only offer superseded by the real reply is stale.
      // On upgrade, free-form options from a turn of unknown task revision cannot describe the current task.
      await pool.query(
        `UPDATE agent_session_events SET data=data-'pblTaskSequence' WHERE session_id=$1 AND type='user_message'`,
        [next.sessionId],
      );
      expect((await view()).suggestionTurn).toBeUndefined();
    });

    it('keeps a consumed guided start closed after reconnecting a lost opening session', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const opening = (await study.send('begin')) as { sessionId: string };
      await study.send('cancel');
      await chatTurn(study.id, 'What is a function?', [textResponse('A named computation.')]);
      const before = await learningView(principal, study.id);
      expect(before.state.collected.greeting?.discussionParticipated).toBe(true);
      expect(before.state.collected.greeting?.decisions).toHaveLength(0);
      await agents.softDeleteSession(opening.sessionId, principal.ownerId);
      const replacement = await enterStep(study.id, [
        textResponse('Here is the rest of the opening.'),
      ]);
      expect(replacement.sessionId).not.toBe(opening.sessionId);
      expect(replacement.session.status).toBe('succeeded');
      expect((await learningView(principal, study.id)).suggestionTurn).toBeUndefined();
    });

    it('recalls an opening remark on demand alongside the submitted choice and tested source', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const recall = 'read_opening_discussion';
      const habit = 'I usually join strings with a plus sign.';
      const suggestion = 'You could also try a template.';
      const opened = await enterStep(study.id, [textResponse(suggestion)]);
      expect(opened.tools[0]).not.toContain(recall);
      await chatTurn(study.id, habit, [textResponse('What matters for your greeting?')]);
      await study.send('decide', {
        decisionId: 'format',
        chosen: 'format',
        rationale: 'Readable.',
      });
      await study.send('next');
      const plan = await enterStep(study.id, [
        readResponse('PLAN.md'),
        toolResponse([await writeCall(study.id, 'PLAN.md', GREETING_PLAN)]),
        textResponse('The plan uses a formatted string.'),
      ]);
      expect(plan.tools[0]).not.toContain(recall);
      expect(JSON.stringify(plan.requests)).not.toContain(habit);
      await study.send('next', { expectedHash: digest(GREETING_PLAN) });
      const implementation = await enterStep(study.id, [
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', GREETING_CODE)]),
        textResponse('The greeting is ready to test.'),
      ]);
      expect(implementation.tools[0]).not.toContain(recall);
      expect(JSON.stringify(implementation.requests)).not.toContain(habit);
      await study.send('evaluate');
      await study.send('collect');
      await study.send('next');

      const recap = await enterStep(study.id, [
        textResponse('Your formatted greeting passed the tests.'),
      ]);
      expect(recap.session.status, recap.session.error).toBe('succeeded');
      expect(recap.tools[0]).toContain(recall);
      expect(JSON.stringify(recap.requests)).not.toContain(habit);
      expect((await learningView(principal, study.id)).actions).toContain('quiz');
      const failed = await chatTurn(study.id, 'How did my starting idea differ?', [
        [{ type: 'error', error: new Error('provider unavailable') }],
      ]);
      expect(failed.session.status).toBe('failed');
      await study.send('retry');
      const answer = await runTurn(failed.sessionId, [
        toolResponse([{ name: recall, input: { query: 'plus sign' } }]),
        toolResponse([{ name: 'read_file', input: { path: 'greeting.py' } }]),
        toolResponse([
          { name: recall, input: { speaker: 'mentor', query: 'template' } },
          { name: recall, input: { speaker: 'learner', query: 'template' } },
          { name: recall, input: { query: 'plus sign' } },
        ]),
        textResponse(
          'You mentioned joining strings. Your saved choice and greeting.py use a formatted string.',
        ),
      ]);
      expect(answer.session.status, answer.session.error).toBe('succeeded');
      expect(JSON.stringify(answer.requests[1])).toContain(habit);
      expect(JSON.stringify(answer.requests[1])).not.toContain(suggestion);
      expect(JSON.stringify(answer.requests[2])).toContain('Hello, {name}!');
      expect(requestHostState(answer.requests[2]!)).toContain('"chosen":"format"');
      const lastRequest = JSON.stringify(answer.requests.at(-1));
      expect(lastRequest).toContain(suggestion);
      expect(lastRequest).toContain('Opening discussion lookup limit reached');
      await study.send('quiz', {
        answers: project.definition.milestones[0]!.quiz.map((q) => q.answer),
      });
      const report = await learningReport(principal, study.id);
      expect(report.journey).toBe('four-stage');
      expect(report.facts).toMatchObject({
        learnerTurns: 2,
        decisions: 1,
        testRuns: 1,
        quizAttempts: 1,
      });
      expect(reportConversationMessages(report).filter((m) => m.text === habit)).toMatchObject([
        { role: 'learner', milestone: 'greeting' },
      ]);
      expect(reportConversationMessages(report).filter((m) => m.text === suggestion)).toMatchObject(
        [{ role: 'discussion' }],
      );
    });

    it('reconnects a missing unfinished opening only on request and preserves the stage decision', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const view = () => learningView(principal, study.id);
      const original = (await study.send('begin')) as { sessionId: string };
      const oldTurn = (await view()).activeTeachingTurn!;
      await study.send('decide', {
        decisionId: 'format',
        chosen: (await view()).decisions[0]!.options[0]!.id,
        rationale: 'Readable.',
      });
      await agents.softDeleteSession(original.sessionId, principal.ownerId);
      const missing = await view();
      expect(missing.roleRun).toMatchObject({ status: 'missing', canRetry: false });
      expect(missing.actions).not.toContain('chat');
      expect(missing.needsOpening).toBe(false);
      expect(missing.actions).toContain('decide');
      expect(missing.canReconnectOpening).toBe(true);
      const reconnect = (await study.send('begin')) as { sessionId: string };
      expect(reconnect.sessionId).not.toBe(original.sessionId);
      expect(await study.send('begin')).toEqual({ alreadyStarted: true });
      await study.send('cancel', { expectedTurn: oldTurn });
      expect((await agents.getSession(reconnect.sessionId))?.status).toBe('queued');
      expect(await store.binding(original.sessionId)).toBeFalsy();
      const result = await runTurn(reconnect.sessionId, [
        textResponse('Your greeting format is saved.'),
      ]);
      expect(result.session.status, result.session.error).toBe('succeeded');
      expect((await view()).state.collected.greeting?.decisions).toEqual(
        missing.state.collected.greeting?.decisions,
      );
      await agents.softDeleteSession(reconnect.sessionId, principal.ownerId);
      const delivered = await view();
      expect(delivered.canReconnectOpening).toBeFalsy();
      expect(delivered.actions).toEqual(expect.arrayContaining(['chat', 'next']));
      const followup = await chatTurn(study.id, 'Why this format?', [
        textResponse('It is readable.'),
      ]);
      expect(followup.session.status).toBe('succeeded');
    });

    it('preserves an interrupted planner write and fences its late worker after reconnection', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const view = () => learningView(principal, study.id);
      await enterStep(study.id, [textResponse('Choose how to format the greeting.')]);
      await study.send('decide', {
        decisionId: 'format',
        chosen: (await view()).decisions[0]!.options[0]!.id,
        rationale: 'Readable.',
      });
      await study.send('next');
      const { sessionId } = (await study.send('begin')) as { sessionId: string };
      const workerId = 'planner-before-reconnect';
      const claim = await agents.claimNextSession(workerId, process.pid, {
        sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      const old = await teachingRunnerConfig({
        sessionId,
        ownerId: principal.ownerId,
        workerId,
        attempt: claim!.attempt,
        signal: new AbortController().signal,
      });
      await invoke(old, 'read_file', { path: 'PLAN.md' });
      await invoke(old, 'write_file', (await writeCall(study.id, 'PLAN.md', GREETING_PLAN)).input);
      await agents.softDeleteSession(sessionId, principal.ownerId);
      const command = { type: 'begin', revision: (await view()).revision, id: randomUUID() };
      const race = await Promise.allSettled([
        commandStudy(principal, study.id, command),
        commandStudy(principal, study.id, { ...command, id: randomUUID() }),
      ]);
      expect(race.some((request) => request.status === 'fulfilled')).toBe(true);
      await commandStudy(principal, study.id, command);
      const planner = (await store.roles(study.id)).filter((b) => b.role === 'planner');
      expect(planner).toHaveLength(1);
      const replacement = planner[0]!.session_id;
      expect(replacement).not.toBe(sessionId);
      expect(await agents.listUserMessages(replacement)).toHaveLength(1);
      const overwrite = await writeCall(study.id, 'PLAN.md', 'Replace the existing plan.');
      await expect(invoke(old, 'write_file', overwrite.input)).rejects.toThrow();
      expect((await view()).actions).not.toContain('next');
      const recovered = await runTurn(replacement, [
        toolResponse([overwrite]),
        textResponse('The saved plan implements your selected format.'),
      ]);
      expect(recovered.session.status, recovered.session.error).toBe('succeeded');
      expect((await view()).planApprovalHash).toBe(digest(GREETING_PLAN));
      expect(await recordedEdits(study.id, 1)).toHaveLength(1);
    });

    it('keeps decisions and follow-ups during a stopped opening and offers planning when the resumed opening finishes', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const view = () => learningView(principal, study.id);
      expect((await view()).canResumeOpening).toBeFalsy();
      await study.send('begin');
      // Stop before a worker has even delivered the queued host opening.
      await study.send('cancel');
      expect((await view()).canResumeOpening).toBe(true);
      expect((await view()).actions).toContain('chat');
      expect(await study.send('begin')).toEqual({ alreadyStarted: true });
      for (const question of ['What does return mean?', 'Can you give another example?']) {
        const reply = await chatTurn(study.id, question, [
          textResponse('The caller receives the value.'),
        ]);
        expect(reply.session.status, reply.session.error).toBe('succeeded');
        expect(reply.requests).toHaveLength(1);
        expect(retainedRequestMessages(reply.requests[0]!).at(-1)).toEqual({
          role: 'user',
          content: question,
        });
        expect(requestHostState(reply.requests[0]!)).toContain('The opening is paused');
        const stillPaused = await view();
        expect(stillPaused.canResumeOpening).toBe(true);
        expect(stillPaused.actions).toContain('decide');
        expect(stillPaused.actions).not.toContain('next');
        expect(stillPaused.decisions[0]?.id).toBe('format');
      }
      const question = (await view()).decisions[0]!;
      await study.send('decide', {
        decisionId: question.id,
        chosen: question.options[0]!.id,
        rationale: 'Readable.',
      });
      const paused = await view();
      expect(paused.canResumeOpening).toBe(true);
      expect(paused.actions).not.toContain('next');
      expect(paused.state.collected.greeting?.openedStages ?? []).not.toContain(0);
      expect(paused.messages.filter((m) => m.role === 'user')).toHaveLength(2);
      await expect(study.send('next')).rejects.toThrow('not available');
      const resumeId = randomUUID();
      const resume = (await study.send('begin', { resumeOpening: true, id: resumeId })) as {
        sessionId: string;
      };
      expect((await view()).actions).not.toContain('next');
      const result = await runTurn(resume.sessionId, [
        textResponse('Here is the rest of the introduction.'),
      ]);
      expect(result.session.status, result.session.error).toBe('succeeded');
      const ready = await view();
      expect(ready.conversation?.at(-1)?.retryCommandId).toBe(resumeId);
      expect(ready.actions).toContain('next');
      expect(ready.suggestionTurn).toBeUndefined();
      expect(ready.state.collected.greeting?.decisions).toEqual(
        paused.state.collected.greeting?.decisions,
      );
      await study.send('next');
      expect((await view()).state.position.stageIndex).toBe(1);
    });

    it('resumes an opening whose complete reply reached the learner just before stop without repeating it', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      let stopping: Awaited<ReturnType<typeof learningView>> | undefined;
      mocked.beforeModelFrames = async () => {
        mocked.beforeModelFrames = undefined;
        const view = await learningView(principal, study.id);
        await study.send('cancel', { expectedTurn: view.activeTeachingTurn });
        // A running worker still owns the turn until it acknowledges the stop.
        stopping = await learningView(principal, study.id);
        await expect(study.send('next')).rejects.toMatchObject({ reason: 'PBL_TEACHING_BUSY' });
      };
      onTestFinished(() => {
        mocked.beforeModelFrames = undefined;
      });
      const words = 'Choose how to format the greeting, or ask me about return values.';
      const stopped = await enterStep(study.id, [textResponse(words)]);
      expect(stopping).toMatchObject({ busy: true, roleRun: { status: 'running' } });
      expect(stopping?.canResumeOpening).toBeFalsy();
      expect(stopped.session.status).toBe('cancelled');
      expect(await learningView(principal, study.id)).toMatchObject({
        busy: false,
        roleRun: { status: 'cancelled', pausedByLearner: true, canRetry: true },
        canResumeOpening: true,
      });
      await study.send('begin', { resumeOpening: true });
      const resumed = await runTurn(stopped.sessionId, []);
      expect(resumed.session.status, resumed.session.error).toBe('succeeded');
      expect(resumed.requests).toHaveLength(0);
      expect((await storedReplies(stopped.sessionId)).filter(Boolean)).toEqual([words]);
      expect((await learningView(principal, study.id)).actions).toContain('decide');
    });
    it.each(['failed', 'cancelled'] as const)(
      'continues the same learner question after a %s partial reply and a completed tool',
      async (outcome) => {
        const study = await freshStudy(fourStageStudyProject(project));
        onTestFinished(() => {
          mocked.beforeModelFrames = undefined;
          return releasePreparationFixtures([study.id]);
        });
        await enterStep(study.id, [textResponse('Choose the greeting format.')]);
        const question = 'Please explain the value returned, in English.';
        const { sessionId } = (await study.send('chat', { text: question })) as {
          sessionId: string;
        };
        const turn = (await learningView(principal, study.id)).activeTeachingTurn!;
        const prefix = 'A function can return a value to';
        if (outcome === 'cancelled') {
          // Stop during the second model request, after the language tool has committed.
          mocked.beforeModelFrames = async () => {
            mocked.beforeModelFrames = async () => {
              mocked.beforeModelFrames = undefined;
              await study.send('cancel', { expectedTurn: turn });
            };
          };
        }
        const stopped = await runTurn(sessionId, [
          toolResponse([
            { name: 'set_response_language', input: { locale: 'en-US', source: 'explicit' } },
          ]),
          [
            { type: 'text-delta', text: prefix },
            { type: 'error', error: new Error('stream interrupted') },
          ],
        ]);
        expect(stopped.session.status, stopped.session.error).toBe(outcome);
        const view = await learningView(principal, study.id);
        expect(view.roleRun?.pausedTurn).toEqual(outcome === 'cancelled' ? turn : undefined);
        expect(view.roleRun?.pausedByLearner).toBe(outcome === 'cancelled' ? true : undefined);
        const old = view.conversation!.at(-1)!;
        expect(old.parts).toContainEqual(expect.objectContaining({ kind: 'text', text: prefix }));
        expect(old.parts).toContainEqual(
          expect.objectContaining({ name: 'set_response_language', status: 'succeeded' }),
        );
        const before = await agents.listUserMessages(sessionId);
        await study.send('retry', outcome === 'cancelled' ? { expectedTurn: turn } : {});
        if (outcome === 'cancelled') {
          const retry = (await learningView(principal, study.id)).activeTeachingTurn!;
          await study.send('cancel', { expectedTurn: retry });
          await expect(study.send('retry', { expectedTurn: turn })).rejects.toThrow(
            'paused teaching turn changed',
          );
          await study.send('retry', { expectedTurn: retry });
        }
        const rest = ' its caller. That value can be used in another expression.';
        const resumed = await runTurn(sessionId, [textResponse(rest)]);
        expect(resumed.session.status, resumed.session.error).toBe('succeeded');
        expect(resumed.requests).toHaveLength(1);
        const wire = resumed.requests[0]!;
        expect(requestHostState(wire)).toContain(prefix);
        expect(requestHostState(wire)).toContain('Continue the same interrupted answer');
        expect(retainedRequestMessages(wire)).toContainEqual({ role: 'user', content: question });
        expect(retainedRequestMessages(wire)).toContainEqual(
          expect.objectContaining({
            role: 'tool',
            content: expect.arrayContaining([
              expect.objectContaining({ toolName: 'set_response_language' }),
            ]),
          }),
        );
        expect(await evidenceOf(study.id, 'response-language')).toHaveLength(1);
        expect(await agents.listUserMessages(sessionId)).toEqual(before);
        const answer = (await learningView(principal, study.id)).conversation!.at(-1)!;
        expect(answer.id).toBe(old.id);
        expect(
          answer.parts.filter((part) => part.kind === 'text').map((part) => part.text),
        ).toEqual([prefix, rest]);

        const fresh = await chatTurn(study.id, 'What is an argument?', [
          textResponse('An argument is an input.'),
        ]);
        expect(requestHostState(fresh.requests[0]!)).not.toContain(
          'Continue the same interrupted answer',
        );
      },
    );
    it('supersedes the named live teaching turn once and fences its worker before the new question', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const currentView = () => learningView(principal, study.id);
      const { sessionId } = (await study.send('begin')) as { sessionId: string };
      const before = await currentView();
      const workerId = 'interrupted-teaching-worker';
      const claim = await agents.claimNextSession(workerId, process.pid, {
        sessionId,
        leaseTtlMs: 30000,
        maxAttempts: 5,
      });
      expect(claim).toBeTruthy();
      const expectedTurn = before.roleRun!.turn!;
      expect(expectedTurn).toEqual(before.activeTeachingTurn);
      const frame = (type: string, data: Record<string, unknown>) =>
        agents.appendRunEvent(sessionId, workerId, {
          ts: Date.now(),
          attempt: claim!.attempt,
          type,
          data,
        });
      const prose = (text: string) => ({
        message: { role: 'assistant', content: [{ type: 'text', text }] },
      });
      await frame('session_start', {});
      await frame('message_start', prose(''));
      await frame('message_update', prose('Visible. Unread ending.'));
      const shown = (await currentView()).conversation!.at(-1)!;
      await frame('session_interrupted', { reason: 'runner shutdown' });
      await frame('session_resumed', { reason: 'crash' });
      await frame('message_start', prose(''));
      await frame('message_update', prose('Second worker, still unread.'));
      expect((await currentView()).conversation!.at(-1)!.id).not.toBe(shown.id);
      const ask = {
        id: randomUUID(),
        revision: before.revision,
        text: 'What does the function return?',
        expectedTurn,
        displayCursor: {
          replyId: shown.id,
          partId: shown.parts.find((p) => p.kind === 'text')!.id,
          offset: 'Visible.'.length,
        },
      };
      await expect(study.send('chat', { ...ask, text: ' ' })).rejects.toThrow();
      await expect(
        study.send('chat', { ...ask, displayCursor: { replyId: 'other-turn', partId: null } }),
      ).rejects.toThrow();
      await expect(study.send('chat', { ...ask, displayCursor: {} })).rejects.toThrow();
      await expect(
        study.send('chat', {
          ...ask,
          expectedTurn: { sessionId, inputSeq: expectedTurn.inputSeq + 1 },
        }),
      ).rejects.toThrow();
      await agents.assertActiveLease(sessionId, workerId, claim!.attempt, store.pool);

      expect(await study.send('chat', ask)).toEqual({ sessionId });
      expect(await study.send('chat', ask)).toEqual({ sessionId });
      await expect(
        agents.assertActiveLease(sessionId, workerId, claim!.attempt, store.pool),
      ).rejects.toThrow();
      expect(
        (await agents.listUserMessages(sessionId)).map((m) => m.text).filter((t) => t === ask.text),
      ).toHaveLength(1);
      await expect(study.send('chat', { ...ask, id: randomUUID() })).rejects.toThrow();
      const queued = await currentView();
      expect(queued.roleRun?.turn?.inputSeq).toBeGreaterThan(expectedTurn.inputSeq);
      expect(
        queued.conversation?.find((entry) => entry.id === ask.displayCursor.replyId),
      ).toMatchObject({
        pausedByLearner: true,
        displayCursor: ask.displayCursor,
      });

      expect(
        queued.conversation
          ?.flatMap((entry) => entry.parts)
          .filter((p) => p.kind === 'text')
          .map((p) => p.text),
      ).toEqual(['Visible.', ask.text]);
      const { conversationPage } = await import('@/lib/server/pbl-v3/conversation-page');
      const page = await conversationPage(
        principal,
        new URLSearchParams({
          id: study.id,
          sessionId,
          through: String(await agents.lastEventSeq(sessionId)),
        }),
      );
      expect(
        page.conversation
          .flatMap((entry) => entry.parts)
          .filter((p) => p.kind === 'text')
          .map((p) => p.text),
      ).toEqual(['Visible.', ask.text]);

      const answer = await runTurn(
        sessionId,
        [textResponse('It returns greeting text.')],
        async () => {
          await expect(
            agents.assertActiveLease(sessionId, workerId, claim!.attempt, store.pool),
          ).rejects.toThrow();
        },
      );
      expect(answer.session.status, answer.session.error).toBe('succeeded');
      expect((await currentView()).canResumeOpening).toBe(true);
    });

    it.each(['middle', 'before the first word'] as const)(
      'preserves a superseded reading cutoff across separately fetched history pages: %s',
      async (cut) => {
        const study = await freshStudy(fourStageStudyProject(project));
        onTestFinished(() => releasePreparationFixtures([study.id]));
        await enterStep(study.id, [textResponse('An earlier complete explanation.')]);
        const { sessionId } = (await study.send('chat', { text: 'Explain all the steps.' })) as {
          sessionId: string;
        };
        const waiting = await learningView(principal, study.id);
        const worker = 'paged-follow-up';
        const claim = await agents.claimNextSession(worker, process.pid, {
          sessionId,
          leaseTtlMs: 30000,
          maxAttempts: 5,
        });
        for (let i = 0; i < 190; i++) {
          const event = { attempt: claim!.attempt, ts: Date.now() };
          await agents.appendRunEvent(sessionId, worker, {
            ...event,
            type: 'message_start',
            data: {},
          });
          await agents.appendRunEvent(sessionId, worker, {
            ...event,
            type: 'message_end',
            data: {
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: `Step ${i}. Additional details.` }],
              },
            },
          });
        }
        if (cut === 'before the first word') {
          await agents.appendRunEvent(sessionId, worker, {
            ts: Date.now(),
            attempt: claim!.attempt,
            type: 'session_end',
            data: { status: 'succeeded' },
          });
          await agents.finishSession(sessionId, worker, {
            status: 'succeeded',
            expectedAttempt: claim!.attempt,
          });
        }
        const current = await learningView(principal, study.id);
        const reply = current.conversation!.at(-1)!;
        const part = reply.parts.find((p) => p.kind === 'text' && p.text.startsWith('Step 90.'))!;
        const displayCursor =
          cut === 'middle'
            ? { replyId: reply.id, partId: part.id, offset: 'Step 90.'.length }
            : { replyId: waiting.conversation!.at(-1)!.id, partId: null };
        await study.send('chat', {
          expectedTurn: waiting.roleRun!.turn,
          displayCursor,
          text: 'About step 90.',
        });
        const { conversationPage } = await import('@/lib/server/pbl-v3/conversation-page');
        const { mergeConversationHistory } = await import('@/lib/pbl/v3/conversation');
        const through = String(await agents.lastEventSeq(sessionId));
        const pages = [];
        let before: number | null = null;
        do {
          const page = await conversationPage(
            principal,
            new URLSearchParams({
              id: study.id,
              sessionId,
              through,
              ...(before !== null ? { before: String(before) } : {}),
            }),
          );
          for (const entry of page.conversation)
            for (const part of entry.parts) {
              if (part.kind !== 'text' || !part.text.startsWith('Step ')) continue;
              const number = Number(part.text.match(/^Step (\d+)/)![1]);
              expect(cut).toBe('middle');
              expect(number).toBeLessThanOrEqual(90);
              if (number === 90) expect(part.text).toBe('Step 90.');
            }
          pages.unshift(page.conversation);
          before = page.nextBefore;
        } while (before !== null);
        expect(pages.length).toBeGreaterThan(2);
        const history = mergeConversationHistory(pages);
        const shown = history
          .flatMap((e) => e.parts)
          .filter((p) => p.kind === 'text')
          .map((p) => p.text);
        expect(shown).toEqual([
          'An earlier complete explanation.',
          'Explain all the steps.',
          ...(cut === 'middle'
            ? [
                ...Array.from({ length: 90 }, (_, i) => `Step ${i}. Additional details.`),
                'Step 90.',
              ]
            : []),
          'About step 90.',
        ]);
        expect(
          history.filter(
            (entry) =>
              entry.speaker !== 'user' && entry.parts.length > 0 && entry.inputId === reply.inputId,
          ),
        ).toHaveLength(cut === 'middle' ? 1 : 0);
      },
    );

    it.each(['original', 'retried'] as const)(
      'preserves prior history when a new question replaces an unseen, finished %s answer',
      async (attempt) => {
        const study = await freshStudy(fourStageStudyProject(project));
        onTestFinished(() => releasePreparationFixtures([study.id]));
        await enterStep(study.id, [textResponse('Previously displayed.')]);
        const { sessionId } = (await study.send('chat', { text: 'First question.' })) as {
          sessionId: string;
        };
        if (attempt === 'retried') {
          const failed = await runTurn(sessionId, [
            [
              { type: 'text-delta', text: 'A partial answer.' },
              { type: 'error', error: new Error('Interrupted') },
            ],
          ]);
          expect(failed.session.status).toBe('failed');
          await study.send('retry');
        }
        const active = await learningView(principal, study.id);
        await runTurn(sessionId, [textResponse('The browser has not shown this answer.')]);
        await study.send('chat', {
          revision: active.revision,
          expectedTurn: active.roleRun!.turn,
          displayCursor: null,
          text: 'Second question.',
        });
        const after = await learningView(principal, study.id);
        const { conversationPage } = await import('@/lib/server/pbl-v3/conversation-page');
        const saved = await conversationPage(
          principal,
          new URLSearchParams({
            id: study.id,
            sessionId,
            through: String(await agents.lastEventSeq(sessionId)),
          }),
        );
        for (const entries of [after.conversation!, saved.conversation]) {
          expect(
            entries.flatMap((e) => e.parts).flatMap((p) => (p.kind === 'text' ? [p.text] : [])),
          ).toEqual([
            'Previously displayed.',
            'First question.',
            ...(attempt === 'retried' ? ['A partial answer.'] : []),
            'Second question.',
          ]);
        }
      },
    );

    it('accepts a question from a finished display without cancelling the finished worker or reusing a stale turn', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const { sessionId } = (await study.send('begin')) as { sessionId: string };
      const before = await learningView(principal, study.id);
      await runTurn(sessionId, [textResponse('First part. Second part.')]);
      const finished = await learningView(principal, study.id);
      expect(finished.activeTeachingTurn).toBeUndefined();
      expect(finished.roleRun?.turn).toEqual(before.roleRun?.turn);
      const reply = finished.conversation!.at(-1)!;
      const cursor = {
        replyId: reply.id,
        partId: reply.parts.find((p) => p.kind === 'text')!.id,
        offset: 'First part.'.length,
      };
      const ask = {
        id: randomUUID(),
        revision: before.revision,
        expectedTurn: before.roleRun!.turn,
        text: 'What is the first part?',
        displayCursor: cursor,
      };
      await study.send('chat', ask);
      await study.send('chat', ask);
      const following = await learningView(principal, study.id);
      expect(following.conversation?.find((entry) => entry.id === reply.id)).toMatchObject({
        status: 'succeeded',
        pausedByLearner: true,
        displayCursor: cursor,
      });
      expect(
        (await agents.listUserMessages(sessionId)).filter((m) => m.text === ask.text),
      ).toHaveLength(1);
      expect(
        (await agents.readEventsAfter(sessionId, 0))
          .filter((e) => e.type === 'session_end')
          .map((e) => e.data),
      ).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    });

    it.each([4, 'checking'.length])(
      'accepts a new question at thinking offset %i after rejecting an out-of-range position',
      async (offset) => {
        const study = await freshStudy(fourStageStudyProject(project));
        onTestFinished(() => releasePreparationFixtures([study.id]));
        const { sessionId } = (await study.send('begin')) as { sessionId: string };
        const worker = 'thinking-worker';
        const claim = await agents.claimNextSession(worker, process.pid, {
          sessionId,
          maxAttempts: 5,
          leaseTtlMs: 30_000,
        });
        expect(claim).toBeTruthy();
        await agents.appendRunEvent(sessionId, worker, {
          attempt: claim!.attempt,
          ts: Date.now(),
          type: 'message_start',
          data: {
            message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'checking' }] },
          },
        });
        const view = await learningView(principal, study.id);
        const reply = view.conversation!.at(-1)!;
        const displayCursor = { replyId: reply.id, partId: reply.parts.at(-1)!.id, offset };
        const question = { expectedTurn: view.activeTeachingTurn, text: 'What are you checking?' };
        await expect(
          study.send('chat', {
            ...question,
            displayCursor: { ...displayCursor, offset: 'checking'.length + 1 },
          }),
        ).rejects.toThrow();
        await agents.assertActiveLease(sessionId, worker, claim!.attempt, store.pool);
        expect(await study.send('chat', { ...question, displayCursor })).toEqual({ sessionId });
        const next = await learningView(principal, study.id);
        const stopped = next.conversation!.find((entry) => entry.id === reply.id);
        expect(stopped).toMatchObject({ pausedByLearner: true, displayCursor });
        expect(stopped!.parts).toContainEqual(
          expect.objectContaining({ kind: 'thinking', text: 'checking'.slice(0, offset) }),
        );
      },
    );
    it('retries an empty failed question as the original input without quoting an older reply', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await enterStep(study.id, [textResponse('Choose the greeting format.')]);
      const question = 'Explain how a caller uses the result.';
      const failed = await chatTurn(study.id, question, [
        [{ type: 'error', error: new Error('interrupted') }],
      ]);
      expect(failed.session.status).toBe('failed');
      const before = await agents.listUserMessages(failed.sessionId);
      await study.send('retry');
      const resumed = await runTurn(failed.sessionId, [
        textResponse('The caller can store the value.'),
      ]);
      expect(resumed.requests).toHaveLength(1);
      const wire = resumed.requests[0]!;
      expect(requestHostState(wire)).not.toContain('Continue the same interrupted answer');
      expect(retainedRequestMessages(wire).at(-1)).toEqual({ role: 'user', content: question });
      expect(await agents.listUserMessages(failed.sessionId)).toEqual(before);
    });
    it('recovers a previously cancelled opening and rejects a late stop after its retry or role change', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const view = () => learningView(principal, study.id);
      const queued = (await study.send('begin')) as { sessionId: string };
      const original = await view();
      const stale = {
        id: randomUUID(),
        type: 'cancel',
        revision: original.revision,
        expectedTurn: original.activeTeachingTurn,
      };
      await commandStudy(principal, study.id, stale);
      // Imported pre-fix rows have the genuine cancellation, but no pause marker.
      await pool.query(
        "DELETE FROM agent_session_events WHERE session_id=$1 AND type='pbl_opening_paused'",
        [queued.sessionId],
      );
      expect((await view()).canResumeOpening).toBe(true);
      const resumeId = randomUUID();
      await study.send('begin', { id: resumeId, resumeOpening: true });
      const retried = (await view()).activeTeachingTurn!;
      expect(retried.inputSeq).toBeGreaterThan(stale.expectedTurn!.inputSeq);
      await commandStudy(principal, study.id, stale);
      expect((await agents.getSession(queued.sessionId))?.status).toBe('queued');
      const delivered = await runTurn(queued.sessionId, [
        textResponse('Choose your greeting format.'),
      ]);
      expect(delivered.session.status, delivered.session.error).toBe('succeeded');
      const { readConversationHistory } = await import('@/lib/server/pbl-v3/conversation-history');
      const { projectConversation } = await import('@/lib/server/pbl-v3/conversation');
      const limited = await readConversationHistory(
        pool,
        queued.sessionId,
        await agents.lastEventSeq(queued.sessionId),
        1,
      );
      const reply = projectConversation(limited, 'discussion', false).at(-1);
      expect(reply).toMatchObject({
        retryCommandId: resumeId,
        status: 'succeeded',
        parts: [expect.objectContaining({ text: 'Choose your greeting format.' })],
      });
      expect((await view()).conversation?.at(-1)?.id).toBe(`${queued.sessionId}:${reply!.id}`);
      await study.send('decide', {
        decisionId: 'format',
        chosen: (await view()).decisions[0]!.options[0]!.id,
        rationale: 'Readable.',
      });
      await study.send('next');
      const plan = (await study.send('begin')) as { sessionId: string };
      await commandStudy(principal, study.id, stale);
      expect((await agents.getSession(plan.sessionId))?.status).toBe('queued');
      expect((await view()).canResumeOpening).toBeFalsy();
      await study.send('cancel', { expectedTurn: (await view()).activeTeachingTurn });
      expect((await view()).canResumeOpening).toBe(true);
      await study.send('begin', { resumeOpening: true });
      const failure = await runTurn(plan.sessionId, [
        [{ type: 'error', error: new Error('provider unavailable') }],
      ]);
      expect(failure.session.status).toBe('failed');
      const broken = await view();
      expect(broken.canResumeOpening).toBeFalsy();
      expect(broken.roleRun?.canRetry).toBe(true);
      expect(studySnapshot(broken).view.actions).toContain('retry');
      expect(broken.actions).not.toContain('chat');
    });
    it.each(['kept', 'reverted', 'lost-session'] as const)(
      'preserves saved learner files during opening recovery and keeps formal tests and recap gates: %s',
      async (edit) => {
        const study = await freshStudy(fourStageStudyProject(project));
        onTestFinished(() => releasePreparationFixtures([study.id]));
        const view = () => learningView(principal, study.id);
        await enterStep(study.id, [textResponse('Choose how to format the greeting.')]);
        await study.send('decide', {
          decisionId: 'format',
          chosen: (await view()).decisions[0]!.options[0]!.id,
          rationale: 'Readable.',
        });
        await study.send('next');
        for (const [path, text] of [
          ['PLAN.md', GREETING_PLAN],
          ['greeting.py', GREETING_CODE],
        ] as const) {
          const queued = (await study.send('begin')) as { sessionId: string };
          await study.send('cancel', { expectedTurn: (await view()).activeTeachingTurn });
          expect((await view()).canResumeOpening).toBe(true);
          const question = await chatTurn(study.id, 'What is the intended change?', [
            textResponse('Return the formatted greeting.'),
          ]);
          expect(question.session.status).toBe('succeeded');
          expect((await view()).actions).not.toContain('next');
          expect((await view()).actions).not.toContain('evaluate');
          const baseline = await (
            await SandboxService.forOwner(principal)
          ).readText((await view()).environmentId!, path);
          await study.send('save', (await writeCall(study.id, path, text)).input);
          if (edit === 'reverted')
            await study.send('save', (await writeCall(study.id, path, baseline)).input);
          let sessionId = queued.sessionId;
          if (edit === 'lost-session') {
            await agents.softDeleteSession(sessionId, principal.ownerId);
            expect((await view()).canReconnectOpening).toBe(true);
            sessionId = ((await study.send('begin')) as { sessionId: string }).sessionId;
          } else await study.send('begin', { resumeOpening: true });
          const resumed = await runTurn(sessionId, [
            readResponse(path),
            toolResponse([
              await writeCall(
                study.id,
                path,
                edit !== 'reverted' ? 'Overwrite the work the learner saved.' : text,
              ),
            ]),
            textResponse(
              'I checked the saved file. It implements your choice to return a formatted greeting.',
            ),
          ]);
          expect(resumed.session.status, resumed.session.error).toBe('succeeded');
          expect(requestHostState(resumed.requests[0]!)).toContain('Preserve learner edits');
          const current = await view();
          expect(current.canResumeOpening).toBeFalsy();
          expect(
            await (await SandboxService.forOwner(principal)).readText(current.environmentId!, path),
          ).toBe(text);
          if (path === 'PLAN.md') {
            expect(current.planApprovalHash).toBe(digest(text));
            await study.send('next', { expectedHash: current.planApprovalHash });
          } else {
            expect(current.actions).not.toContain('next');
            await study.send('evaluate');
            await study.send('collect');
            await study.send('next');
          }
        }
        const recap = (await study.send('begin')) as { sessionId: string };
        await study.send('cancel');
        const before = await view();
        expect(before.questions).toEqual([]);
        expect(before.actions).not.toContain('quiz');
        await chatTurn(study.id, 'Which file implements my choice?', [
          textResponse('greeting.py.'),
        ]);
        expect((await view()).reportAvailable).toBe(false);
        let recapId = recap.sessionId;
        if (edit === 'lost-session') {
          await agents.softDeleteSession(recapId, principal.ownerId);
          expect((await view()).canReconnectOpening).toBe(true);
          recapId = ((await study.send('begin')) as { sessionId: string }).sessionId;
        } else await study.send('begin', { resumeOpening: true });
        const summary = await runTurn(recapId, [
          textResponse('The passing tests confirm your greeting. Here is the recap.'),
        ]);
        expect(summary.session.status).toBe('succeeded');
        expect((await view()).actions).toContain('quiz');
        expect((await view()).reportAvailable).toBe(false);
      },
    );
    it('keeps a failed opening on its error recovery path until the actual opening succeeds', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const failed = await enterStep(study.id, [
        [{ type: 'error', error: new Error('provider unavailable') }],
      ]);
      expect(failed.session.status).toBe('failed');
      const v = await learningView(principal, study.id);
      expect(v.canResumeOpening).toBeFalsy();
      expect(v.roleRun?.canRetry).toBe(true);
      expect(v.actions).not.toContain('chat');
      await expect(study.send('chat', { text: 'May I start early?' })).rejects.toThrow(
        'not available',
      );
      await study.send('retry');
      const delivered = await runTurn(failed.sessionId, [
        textResponse('Here is the introduction.'),
      ]);
      expect(delivered.session.status).toBe('succeeded');
    });

    it('accepts decisions during the opening and follow-up but waits for idle roles before testing, advancing or grading', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => {
        mocked.beforeModelFrames = undefined;
        return releasePreparationFixtures([study.id]);
      });
      const view = () => learningView(principal, study.id);
      const begin = (await study.send('begin')) as { sessionId: string };
      const queued = await view();
      expect(queued).toMatchObject({ busy: true, canSubmitDecisionDuringReply: true });
      const decide = {
        type: 'decide',
        decisionId: 'format',
        chosen: queued.decisions[0]!.options[0]!.id,
        rationale: 'I want the name in the greeting.',
      };
      const busyError = { status: 409, reason: 'PBL_TEACHING_BUSY' };
      // The same command can be replayed safely while the opening is still queued.
      const first = { ...decide, id: randomUUID(), revision: queued.revision };
      await commandStudy(principal, study.id, first);
      await commandStudy(principal, study.id, first);
      expect((await view()).actions).not.toContain('next');
      await expect(study.send('next')).rejects.toMatchObject(busyError);
      expect((await agents.getSession(begin.sessionId))?.status).toBe('queued');

      const submitDuringStream = async (rationale: string, openingDelivered: boolean) => {
        const streaming = await view();
        expect(streaming).toMatchObject({ busy: true, canSubmitDecisionDuringReply: true });
        expect(streaming.roleRun?.status).toBe('running');
        await study.send('decide', { ...decide, rationale });
        expect((await view()).actions.includes('next')).toBe(openingDelivered);
        await expect(study.send('next')).rejects.toMatchObject(busyError);
        expect((await view()).activeTeachingTurn).toEqual(streaming.activeTeachingTurn);
      };
      mocked.beforeModelFrames = async () => {
        mocked.beforeModelFrames = undefined;
        await submitDuringStream('I chose while the first message was streaming.', false);
      };
      const opened = await runTurn(begin.sessionId, [
        textResponse('Choose how to format the greeting.'),
      ]);
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      mocked.beforeModelFrames = async () => {
        mocked.beforeModelFrames = undefined;
        await submitDuringStream('The explanation makes the format clearer.', true);
      };
      const answered = await chatTurn(study.id, 'What does the return value mean?', [
        textResponse('The caller gets the greeting text.'),
      ]);
      expect(answered.session.status, answered.session.error).toBe('succeeded');
      // A deliberate stop of an unclaimed question must not replay it ahead of a new question.
      const abandoned = (await study.send('chat', { text: 'Unsent formatting question.' })) as {
        sessionId: string;
      };
      const abandonedSeq = (await agents.listUserMessages(abandoned.sessionId)).at(-1)!.seq;
      await study.send('cancel', { expectedTurn: (await view()).activeTeachingTurn });
      expect((await agents.getSession(abandoned.sessionId))?.status).toBe('cancelled');
      const replacement = (await study.send('chat', { text: 'Explain only the formatter.' })) as {
        sessionId: string;
      };
      expect((await agents.getSession(replacement.sessionId))?.deliveredUserMessageSeq).toBe(
        abandonedSeq,
      );
      const last = await runTurn(replacement.sessionId, [textResponse('It fills in the name.')]);
      expect(last.session.status, last.session.error).toBe('succeeded');
      expect(retainedRequestMessages(last.requests[0]!).at(-1)).toMatchObject({
        role: 'user',
        content: 'Explain only the formatter.',
      });
      const ready = await view();
      expect(ready.busy).toBe(false);
      expect(ready.state.position.stageIndex).toBe(0);
      expect((await collectedFor(study.id)).decisions).toHaveLength(1);
      const exit = { type: 'next', id: randomUUID(), revision: ready.revision };
      await commandStudy(principal, study.id, exit);
      await commandStudy(principal, study.id, exit);

      await enterStep(study.id, [
        readResponse('PLAN.md'),
        toolResponse([await writeCall(study.id, 'PLAN.md', GREETING_PLAN)]),
        textResponse('I saved the plan in PLAN.md.'),
      ]);
      const planChat = (await study.send('chat', { text: 'Explain the plan.' })) as {
        sessionId: string;
      };
      const planView = await view();
      expect(planView.canSubmitDecisionDuringReply).toBeFalsy();
      expect(planView.actions).toContain('next');
      expect(planView.planApprovalHash).toBe(digest(GREETING_PLAN));
      await expect(
        study.send('next', { expectedHash: planView.planApprovalHash }),
      ).rejects.toMatchObject(busyError);
      expect((await agents.getSession(planChat.sessionId))?.status).toBe('queued');
      await runTurn(planChat.sessionId, [textResponse('The plan uses your chosen formatter.')]);
      await expect(
        study.send('next', { expectedHash: digest('different plan') }),
      ).rejects.toMatchObject({
        reason: 'PBL_EXIT_PLAN_CHANGED',
      });

      // Independent recovery after the admission check must still prevent a stage change.
      const readTexts = SandboxService.prototype.readTexts;
      const requeue = vi
        .spyOn(SandboxService.prototype, 'readTexts')
        .mockImplementationOnce(async function (this: SandboxService, ...args) {
          const files = await readTexts.apply(this, args);
          expect(await agents.requeueForRetry(planChat.sessionId)).toBe(true);
          return files;
        });
      try {
        await expect(
          study.send('next', { expectedHash: planView.planApprovalHash }),
        ).rejects.toMatchObject(busyError);
      } finally {
        requeue.mockRestore();
      }
      expect((await view()).state.position.stageIndex).toBe(1);
      expect((await agents.getSession(planChat.sessionId))?.status).toBe('queued');
      await study.send('cancel');
      await study.send('next', { expectedHash: planView.planApprovalHash });

      await enterStep(study.id, [
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', GREETING_CODE)]),
        textResponse('I wrote the approved greeting.'),
      ]);
      const untested = (await study.send('chat', { text: 'Why return a string?' })) as {
        sessionId: string;
      };
      expect((await view()).actions).toContain('evaluate');
      await expect(study.send('evaluate')).rejects.toMatchObject(busyError);
      expect((await view()).evaluation).toBeNull();
      await runTurn(untested.sessionId, [
        [
          { type: 'text-delta', text: 'The caller receives the greeting.' },
          ...toolResponse([
            { name: 'cue_user', input: { options: ['Trace an example', 'Discuss the caller'] } },
          ]),
        ],
      ]);
      expect(conversationSuggestions(await view(), 'Guide me')?.labels).toHaveLength(2);
      await expect(study.send('next')).rejects.toThrow('not available');
      await study.send('evaluate');
      expect(conversationSuggestions(await view(), 'Guide me')).toBeNull();
      await study.send('collect');
      expect((await view()).suggestionTurn).toBeUndefined();
      const testedChat = (await study.send('chat', { text: 'Explain the tested version.' })) as {
        sessionId: string;
      };
      expect((await view()).actions).toContain('next');
      await expect(study.send('next')).rejects.toMatchObject(busyError);
      await expect(study.send('evaluate')).rejects.toMatchObject(busyError);
      expect((await agents.getSession(testedChat.sessionId))?.status).toBe('queued');
      await runTurn(testedChat.sessionId, [
        textResponse('The tests cover the current formatting.'),
      ]);
      expect((await view()).state.position.stageIndex).toBe(2);
      await study.send('next');

      await enterStep(study.id, [textResponse('You can now check what you learned.')]);
      const recap = (await study.send('chat', { text: 'Remind me about expressions.' })) as {
        sessionId: string;
      };
      const questions = project.definition.milestones[0]!.quiz;
      const wrong = { answers: questions.map((q) => (q.answer + 1) % q.options.length) };
      const correct = { answers: questions.map((q) => q.answer) };
      expect((await view()).actions).toContain('quiz');
      await expect(study.send('quiz', wrong)).rejects.toMatchObject(busyError);
      await expect(study.send('quiz', correct)).rejects.toMatchObject(busyError);
      expect((await agents.getSession(recap.sessionId))?.status).toBe('queued');
      expect((await collectedFor(study.id)).quiz).toBeFalsy();
      const interrupted = await runTurn(recap.sessionId, [
        [
          { type: 'text-delta', text: 'An expression produces' },
          { type: 'error', error: new Error('stream interrupted') },
        ],
      ]);
      expect(interrupted.session.status).toBe('failed');
      await study.send('retry');
      const resumed = await runTurn(recap.sessionId, [textResponse(' a value.')]);
      expect(requestHostState(resumed.requests[0]!)).toContain('An expression produces');
      expect(resumed.session.status).toBe('succeeded');
      expect((await collectedFor(study.id)).quiz).toBeFalsy();
      await study.send('quiz', wrong);
      expect((await view()).reportAvailable).toBe(false);
      await study.send('quiz', correct);
      expect((await view()).reportAvailable).toBe(true);
    });

    it('retests a failed export only when the declared result changes, preserving the code and case order', async () => {
      const lesson = structuredClone(fourStageStudyProject(project));
      lesson.application = {
        title: 'Greeting cards',
        description: 'Export a greeting card.',
        argv: ['python3', 'greeting.py'],
        port: 8000,
        healthPath: '/',
      };
      lesson.assessmentWorkspace = 'snapshot';
      lesson.definition.milestones[0]!.publicTestFeedback = {
        card: 'Export a card for Ada.',
        length: 'Export a card for Ada.',
      };
      lesson.evaluations.greeting = {
        cases: [
          {
            id: 'render',
            argv: [
              'python3',
              '-c',
              `from greeting import greet
from pathlib import Path
Path('rendered.txt').write_text(greet('Ada'))
Path('output.json').write_text('{"text":"Hello, Ada!"}')
print(greet('Ada'))`,
            ],
            stdout: 'Hello, Ada!\n',
          },
          {
            id: 'card',
            submissionFile: 'output.json',
            argv: [
              'python3',
              '-c',
              `import json, sys
from pathlib import Path
card = json.loads(sys.stdin.read() or '{}')
print(card.get('text') == Path('rendered.txt').read_text())`,
            ],
            stdout: 'True\n',
          },
          {
            id: 'length',
            submissionFile: 'output.json',
            argv: [
              'python3',
              '-c',
              "import json,sys; print(len(json.loads(sys.stdin.read() or '{}').get('text','')))",
            ],
            stdout: '11\n',
          },
        ],
      };
      const selection = vi.spyOn(catalog, 'installedProject').mockReturnValue(lesson);
      onTestFinished(() => selection.mockRestore());
      const study = await freshStudy(lesson);
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const view = () => learningView(principal, study.id);
      const output = join(mocked.root, (await view()).environmentId!, 'output.json');
      const read = SandboxService.prototype.readText;
      let exported = false;
      const reads = vi
        .spyOn(SandboxService.prototype, 'readText')
        .mockImplementation(async function (this: SandboxService, id, path, signal) {
          if (path === 'output.json' && !exported)
            throw new SandboxError('SANDBOX_FILE_NOT_FOUND', 404, 'File not found.');
          return read.call(this, id, path, signal);
        });
      onTestFinished(() => reads.mockRestore());
      await enterStep(study.id, [textResponse('Choose a greeting format.')]);
      await study.send('decide', {
        decisionId: 'format',
        chosen: 'format',
        rationale: 'Readable.',
      });
      await study.send('next');
      await enterStep(study.id, [
        toolResponse([await writeCall(study.id, 'PLAN.md', GREETING_PLAN)]),
        textResponse('The plan is ready.'),
      ]);
      await study.send('next', { expectedHash: digest(GREETING_PLAN) });
      await enterStep(study.id, [
        toolResponse([await writeCall(study.id, 'greeting.py', GREETING_CODE)]),
        textResponse('Try exporting a card.'),
      ]);

      const testCard = async (interrupted = false) => {
        const current = await view();
        expect(current.actions).toContain('evaluate');
        expect(current.files).not.toContain('output.json');
        if (current.testedVersion === 'current')
          expect(current.submissionInput).toEqual({
            hint: 'Export a card for Ada.',
            changed: true,
          });
        const request = { id: randomUUID(), revision: current.revision };
        if (interrupted) {
          const start = vi
            .spyOn(SandboxService.prototype, 'startCommand')
            .mockRejectedValueOnce(new Error('Interrupted dispatch'));
          try {
            await expect(study.send('evaluate', request)).rejects.toThrow('Interrupted dispatch');
          } finally {
            start.mockRestore();
          }
        }
        await study.send('evaluate', request);
        await study.send('collect');
        return (await collectedFor(study.id)).tests!;
      };
      const expectLocked = async () => {
        expect((await view()).actions).not.toContain('evaluate');
        await expect(study.send('evaluate')).rejects.toMatchObject({
          reason: 'PBL_TEST_ALREADY_RECORDED',
        });
      };
      const initial = await testCard();
      expect(initial.status).toBe('failed');
      expect(initial.publicDiagnostics?.caseResults).toMatchObject([
        { id: 'render', passed: true },
        { id: 'card', passed: false, reason: 'output' },
        { id: 'length', passed: false, reason: 'output' },
      ]);
      await expectLocked();
      exported = true;
      await writeFile(output, '{');
      await expectLocked();
      const wrong = JSON.stringify({ text: 'Hello, Lin!' });
      await writeFile(output, wrong);
      const second = await testCard(true);
      expect(second).toMatchObject({ status: 'failed', submissionHash: digest(wrong) });
      await writeFile(output, JSON.stringify({ text: 'Hello, Ada!' }));
      expect((await view()).actions).toContain('evaluate');
      // A previously enabled button cannot admit the old result.
      await writeFile(output, wrong);
      await expectLocked();
      await writeFile(output, JSON.stringify({ text: 'Hello, Ada!' }));
      const passed = await testCard();
      expect(passed.status).toBe('passed');
      for (const receipt of [second, passed]) {
        expect(receipt.revision.id).toBe(initial.revision.id);
        expect(receipt.codeArtifactId).toBe(initial.codeArtifactId);
      }
      await writeFile(output, wrong);
      await expectLocked();
      const accepted = await view();
      expect(accepted.submissionInput).toBeUndefined();
      expect(accepted.actions).toContain('next');
      expect(accepted.state.milestones[0]!.evaluationIds).toEqual([
        initial.id,
        second.id,
        passed.id,
      ]);
      // An export cannot resolve a separate failure in the implementation.
      await writeFile(
        join(mocked.root, accepted.environmentId!, 'greeting.py'),
        'def greet(name): return "Hi"',
      );
      const broken = await testCard();
      expect(broken.publicDiagnostics?.caseResults?.map((item) => item.passed)).toEqual([
        false,
        false,
        true,
      ]);
      await writeFile(output, '{"text":"Hi"}');
      await expectLocked();
      expect((await view()).submissionInput).toBeUndefined();
    });

    it('submits a decision without leaving, accepts the edited plan, repairs and retests in place, then finishes on the quiz', async () => {
      const study = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const view = () => learningView(principal, study.id);
      const decide = {
        decisionId: 'format',
        chosen: 'fstring',
        rationale: 'I want to see the name in the template.',
      };
      expect((await view()).milestones?.[0]?.stages).toHaveLength(4);
      expect((await view()).decisions).toEqual([]);
      await expect(study.send('chat', { text: 'A question during the opening.' })).rejects.toThrow(
        'not available',
      );
      expect((await view()).needsOpening).toBe(true);
      await expect(study.send('decide', decide)).rejects.toThrow('not available');
      await enterStep(study.id, [
        textResponse('A function returns a greeting. Choose a way to format it.'),
      ]);
      const decisionView = await view();
      expect(decisionView.decisions[0]?.id).toBe('format');
      decide.chosen = decisionView.decisions[0]!.options[0]!.id;
      await study.send('decide', decide);
      expect((await view()).actions).toEqual(expect.arrayContaining(['next', 'chat']));
      await chatTurn(study.id, 'Can I still ask about the return value?', [
        textResponse('Yes. The caller receives the text.'),
      ]);
      expect((await view()).state.position.stageIndex).toBe(0);
      await study.send('next');

      await enterStep(study.id, [
        readResponse('PLAN.md'),
        toolResponse([await writeCall(study.id, 'PLAN.md', GREETING_PLAN)]),
        textResponse('I planned the chosen formatting method in PLAN.md.'),
      ]);
      const planRead = vi.spyOn(SandboxService.prototype, 'readText');
      try {
        planRead.mockRejectedValueOnce(new Error('Source read unavailable'));
        const unverified = await view();
        expect(unverified.planApprovalHash).toBeNull();
        expect(unverified.actions).not.toContain('next');
        planRead.mockResolvedValueOnce('');
        expect((await view()).planApprovalHash).toBeUndefined();
      } finally {
        planRead.mockRestore();
      }
      const firstHash = (await view()).planApprovalHash;
      expect(firstHash).toBe(digest(GREETING_PLAN));
      const amended = GREETING_PLAN + ' Keep punctuation unchanged.';
      await study.send('save', { path: 'PLAN.md', expectedHash: firstHash, text: amended });
      await expect(study.send('next', { expectedHash: firstHash })).rejects.toMatchObject({
        reason: 'PBL_EXIT_PLAN_CHANGED',
      });
      await study.send('next', { expectedHash: (await view()).planApprovalHash });
      expect((await collectedFor(study.id)).plan?.contentHash).toBe(digest(amended));

      const wrong = 'def greet(name):\n    return "wrong"\n';
      const coder = await enterStep(study.id, [
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', wrong)]),
        textResponse('I wrote the implementation in greeting.py. You can run the tests.'),
      ]);
      await expect(study.send('next')).rejects.toThrow('not available');
      // Interrupted assessment is not a code diagnosis. Retest without asking Coder to edit.
      await study.send('evaluate');
      await expect(
        study.send('chat', {
          text: 'A question from the paused explanation.',
          expectedTurn: (await view()).roleRun!.turn,
        }),
      ).rejects.toMatchObject({ reason: 'PBL_TEACHING_BUSY' });
      const interrupted = await store.get(study.id, principal.ownerId);
      await pool.query(
        'UPDATE sandbox_commands SET result_json=$3 WHERE environment_id=$1 AND id=$2',
        [
          interrupted.environment_id,
          interrupted.evaluation!.id,
          JSON.stringify({
            id: interrupted.evaluation!.id,
            state: 'failed',
            exitCode: null,
            stdout: '',
            stderr: '',
            truncated: false,
          }),
        ],
      );
      await study.send('collect');
      expect((await collectedFor(study.id)).remediation?.kind).toBe('evaluation_recovery');
      expect((await view()).repairingTest).toBeUndefined();
      expect((await agents.getSession(coder.sessionId))?.status).toBe('succeeded');
      // Collecting a result has no model dependency. Only an explicit repair checks access.
      await study.send('evaluate');
      const permission = vi
        .spyOn(await import('@/lib/server/model-config/runtime'), 'assertWorkspaceModelsAuthorized')
        .mockRejectedValueOnce(new Error('Model access changed'));
      try {
        await study.send('collect');
        expect(permission).not.toHaveBeenCalled();
        await expect(
          study.send('repair', { evaluationId: (await collectedFor(study.id)).tests!.id }),
        ).rejects.toThrow('Model access changed');
        expect(permission).toHaveBeenCalledWith(principal.ownerId, ['agent']);
        expect((await collectedFor(study.id)).tests?.status).toBe('failed');
        expect((await agents.getSession(coder.sessionId))?.status).toBe('succeeded');
        expect((await view()).actions).toContain('edit');
        expect((await view()).actions).not.toContain('evaluate');
        expect((await view()).repairingTest).toBeUndefined();
      } finally {
        permission.mockRestore();
      }
      const failedView = await view();
      const firstFailure = (await collectedFor(study.id)).tests!.id;
      expect(failedView.repairAction).toEqual({ type: 'repair', evaluationId: firstFailure });
      await expect(study.send('evaluate')).rejects.toMatchObject({
        reason: 'PBL_TEST_ALREADY_RECORDED',
      });
      const request = {
        ...failedView.repairAction!,
        id: randomUUID(),
        revision: failedView.revision,
      };
      await Promise.all([
        commandStudy(principal, study.id, request),
        commandStudy(principal, study.id, request),
      ]);
      const repairing = await view();
      expect(repairing.repairingTest).toBe(true);
      await expect(
        study.send('chat', {
          text: 'A question while the repair is running.',
          expectedTurn: repairing.roleRun!.turn,
        }),
      ).rejects.toMatchObject({ reason: 'PBL_TEACHING_BUSY' });
      expect((await view()).activeTeachingTurn).toEqual(repairing.activeTeachingTurn);
      const broken = await runTurn(coder.sessionId, [
        [{ type: 'error', error: new Error('provider unavailable') }],
      ]);
      expect(broken.session.status).toBe('failed');
      expect((await view()).repairAction).toEqual({ type: 'retry', evaluationId: firstFailure });
      await expect(study.send('repair', { evaluationId: firstFailure })).rejects.toMatchObject({
        reason: 'PBL_REPAIR_STALE',
      });
      const saveCode = async (text: string) =>
        study.send('save', (await writeCall(study.id, 'greeting.py', text)).input);
      const different = wrong + '# learner change\n';
      await saveCode(different);
      expect(await view()).toMatchObject({
        testedVersion: 'changed',
        roleRun: { canRetry: false },
      });
      expect((await view()).repairAction).toBeUndefined();
      await expect(study.send('retry')).rejects.toMatchObject({ reason: 'PBL_REPAIR_STALE' });
      // The worker can independently requeue a stranded input. Even a fresh file hash
      // must not let that old host repair overwrite the learner's newer code.
      await agents.requeueForRetry(coder.sessionId);
      await runTurn(coder.sessionId, [
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', GREETING_CODE)]),
        [{ type: 'error', error: new Error('provider unavailable') }],
      ]);
      const kept = await (
        await SandboxService.forOwner(principal)
      ).readText((await view()).environmentId!, 'greeting.py');
      expect(kept).toBe(different);
      await saveCode(wrong);
      expect((await view()).repairAction).toEqual({ type: 'retry', evaluationId: firstFailure });
      // A direct retry keeps the original input, including when the provider fails again.
      await study.send('retry', { evaluationId: firstFailure });
      const retryFailed = await runTurn(coder.sessionId, [
        [{ type: 'error', error: new Error('provider unavailable') }],
      ]);
      expect(retryFailed.session.status).toBe('failed');
      await study.send('chat', { text: 'Which check failed?' });
      const currentQuestion = (await view()).activeTeachingTurn!;
      mocked.beforeModelFrames = async () => {
        mocked.beforeModelFrames = undefined;
        await study.send('cancel', { expectedTurn: currentQuestion });
      };
      const pausedQuestion = await runTurn(coder.sessionId, [
        [
          { type: 'text-delta', text: 'The greeting text' },
          { type: 'error', error: new Error('stream interrupted') },
        ],
      ]);
      expect(pausedQuestion.session.status).toBe('cancelled');
      const twoActions = await view();
      expect(twoActions.roleRun?.pausedTurn).toEqual(currentQuestion);
      expect(twoActions.repairAction).toEqual({ type: 'retry', evaluationId: firstFailure });
      // The paused question and the earlier failed repair are independent actions.
      const inputs = await agents.listUserMessages(coder.sessionId);
      await expect(
        study.send('retry', {
          expectedTurn: currentQuestion,
          evaluationId: firstFailure,
        }),
      ).rejects.toThrow('paused teaching turn changed');
      await study.send('retry', { expectedTurn: currentQuestion });
      const question = await runTurn(coder.sessionId, [
        textResponse(' did not match the expected output.'),
      ]);
      expect(question.session.status).toBe('succeeded');
      expect(requestHostState(question.requests[0]!)).toContain('The greeting text');
      expect(await agents.listUserMessages(coder.sessionId)).toEqual(inputs);
      // The intervening question succeeded. Its terminal frame cannot settle the earlier repair.
      const afterQuestion = await view();
      expect(afterQuestion.roleRun?.canRetry).toBe(false);
      expect(afterQuestion.repairAction).toEqual({ type: 'retry', evaluationId: firstFailure });
      const redispatch = {
        ...afterQuestion.repairAction!,
        id: randomUUID(),
        revision: afterQuestion.revision,
      };
      await Promise.all([
        commandStudy(principal, study.id, redispatch),
        commandStudy(principal, study.id, redispatch),
      ]);
      const firstRepair = await runTurn(coder.sessionId, [
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', different)]),
        textResponse('I saved a change. Run the tests to check it.'),
      ]);
      expect(firstRepair.session.status, firstRepair.session.error).toBe('succeeded');
      expect((await view()).conversation?.at(-1)?.retryCommandId).toBe(redispatch.id);
      expect((await view()).evaluation).toBeNull();
      expect((await view()).testedVersion).toBe('changed');
      // Restore the exact tested bytes after the successful repair. A failure of a later
      // unrelated question can retry that question, but cannot authorize another host repair.
      await saveCode(wrong);
      const ordinaryFailure = await chatTurn(study.id, 'What does the greeting return?', [
        [{ type: 'error', error: new Error('provider unavailable') }],
      ]);
      expect(ordinaryFailure.session.status).toBe('failed');
      expect((await view()).roleRun?.canRetry).toBe(true);
      expect((await view()).repairAction).toBeUndefined();
      await expect(study.send('retry', { evaluationId: firstFailure })).rejects.toMatchObject({
        reason: 'PBL_REPAIR_STALE',
      });
      await saveCode(different);
      await study.send('evaluate');
      await study.send('collect');
      let collected = await collectedFor(study.id);
      expect(collected.tests?.status).toBe('failed');
      expect(collected.code?.id).toBe(collected.tests?.codeArtifactId);
      expect((await view()).role).toBe('coder');
      const failed = collected.tests!.id;
      await study.send('collect', { evaluationId: failed });
      expect((await agents.getSession(coder.sessionId))?.status).toBe('failed'); // Previous, unrelated question.
      expect((await view()).repairingTest).toBeUndefined();
      await study.send('repair', { evaluationId: failed });
      expect((await agents.getSession(coder.sessionId))?.status).toBe('queued');
      expect(await view()).toMatchObject({ busy: true, repairingTest: true });
      let afterRepairWrite: Awaited<ReturnType<typeof view>> | undefined;
      mocked.beforeModelFrames = async () => {
        const progress = await view();
        if (!progress.state.collected[project.definition.milestones[0]!.id]?.tests)
          afterRepairWrite = progress;
      };
      const evidence = vi.spyOn(
        await import('@/lib/server/pbl-v3/evidence'),
        'recordLearningEvidence',
      );
      const wake = vi.spyOn(
        await import('@/lib/server/agent-runtime/event-notify-bus'),
        'notifyDurableAgentEvent',
      );
      onTestFinished(() => {
        evidence.mockRestore();
        wake.mockRestore();
      });
      const repaired = await runTurn(coder.sessionId, [
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', GREETING_CODE)]),
        textResponse('I corrected the return value. Run the tests again.'),
      ]).finally(() => {
        mocked.beforeModelFrames = undefined;
      });
      expect(repaired.session.status, repaired.session.error).toBe('succeeded');
      expect(afterRepairWrite).toMatchObject({ busy: true, repairingTest: true });
      const edit = evidence.mock.calls.findIndex(
        ([, row, actor, kind, detail]) =>
          row.id === study.id &&
          actor === 'coder' &&
          kind === 'file-edit' &&
          detail.text === GREETING_CODE,
      );
      expect(edit).toBeGreaterThanOrEqual(0);
      // Wake the study's SSE readers on the very transaction that confirms the saved bytes.
      expect(
        wake.mock.calls.some(
          ([db, route], index) =>
            db === evidence.mock.calls[edit]![0] &&
            route.kind === 'session' &&
            route.sessionId === study.id &&
            wake.mock.invocationCallOrder[index]! > evidence.mock.invocationCallOrder[edit]!,
        ),
      ).toBe(true);
      expect(JSON.stringify(repaired.requests[0])).toContain('test_repair_request');
      expect((await view()).repairingTest).toBeUndefined();
      await study.send('collect', { evaluationId: failed });
      const dispatches = await pool.query<{ id: string }>(
        `SELECT data->>'pblRepairEvaluationId' AS id FROM agent_session_events
          WHERE session_id=$1 AND type='user_message' AND data ? 'pblRepairEvaluationId'
          ORDER BY seq`,
        [coder.sessionId],
      );
      expect(dispatches.rows.map(({ id }) => id)).toEqual([firstFailure, firstFailure, failed]);
      expect(
        (await view()).messages.some((m) => m.role === 'user' && m.text.includes('Host task')),
      ).toBe(false);
      expect((await view()).evaluation).toBeNull();
      await study.send('evaluate');
      await study.send('collect');
      collected = await collectedFor(study.id);
      expect(collected.tests?.status).toBe('passed');
      expect(collected.code?.id).toBe(collected.tests?.codeArtifactId);
      expect(collected.code?.workspaceRevisionId).toBe(collected.tests?.revision.id);
      const passedId = collected.tests!.id;
      const idle = vi.spyOn(SandboxService.prototype, 'assertWorkspaceIdle');
      try {
        const environmentId = (await store.get(study.id, principal.ownerId)).environment_id!;
        const sandbox = await SandboxStore.open();
        const unverified = await sandbox.exclusive(environmentId, () =>
          learningView(principal, study.id, { passive: true, checkHealth: false }),
        );
        expect(unverified.environment?.ready).toBe(true);
        expect(idle).toHaveBeenCalledWith(environmentId, undefined, {
          allowApplications: true,
        });
        expect(unverified.testedVersion).toBe('unavailable');
        expect(unverified.lastTestResult).toMatchObject({ id: passedId, status: 'passed' });
        expect(unverified.state.collected.greeting?.tests).toBeNull();
        expect(unverified.actions).not.toContain('next');
        expect(unverified.actions).not.toContain('evaluate');
        expect(unverified.repairAction).toBeUndefined();
        const verified = await view();
        expect(verified.testedVersion).toBe('current');
        expect(verified.lastTestResult).toBeUndefined();
        expect(verified.state.collected.greeting?.tests?.id).toBe(passedId);
      } finally {
        idle.mockRestore();
      }
      await expect(study.send('evaluate')).rejects.toMatchObject({
        reason: 'PBL_TEST_ALREADY_RECORDED',
      });
      const amendedCode = GREETING_CODE + '# documented\n';
      mocked.rejectWrite = true;
      try {
        await expect(saveCode(amendedCode)).rejects.toThrow();
      } finally {
        mocked.rejectWrite = false;
      }
      // The write fence cleared the cached verdict, but the provider kept the same bytes.
      expect((await view()).state.collected.greeting?.tests?.id).toBe(passedId);
      await expect(study.send('evaluate')).rejects.toMatchObject({
        reason: 'PBL_TEST_ALREADY_RECORDED',
      });
      await saveCode(amendedCode);
      expect((await view()).actions).not.toContain('next');
      await expect(study.send('next')).rejects.toMatchObject({ reason: 'PBL_EXIT_TESTS_STALE' });
      await saveCode(GREETING_CODE);
      expect((await view()).actions).toContain('next');
      expect((await view()).state.collected.greeting?.tests?.id).toBe(passedId);
      await saveCode(amendedCode);
      const rerun = { id: randomUUID(), type: 'evaluate', revision: (await view()).revision };
      await Promise.all([
        commandStudy(principal, study.id, rerun),
        commandStudy(principal, study.id, rerun),
      ]);
      expect((await view()).evaluation?.id).toBe(rerun.id);
      await study.send('collect', { evaluationId: rerun.id });
      collected = await collectedFor(study.id);
      expect(collected.tests).toMatchObject({ id: rerun.id, status: 'passed' });
      const testedId = collected.code!.id;
      await study.send('next');
      expect((await collectedFor(study.id)).code?.id).toBe(testedId);
      expect((await view()).questions).toEqual([]);
      const quiz = project.definition.milestones[0]!.quiz;
      const answers = quiz.map((question) => question.answer);
      await expect(study.send('quiz', { answers })).rejects.toThrow('not available');
      await enterStep(study.id, [
        textResponse('Your tests confirmed the greeting. Now try the short quiz.'),
      ]);
      expect(quiz.length).toBeGreaterThan(0);
      expect((await view()).questions).toHaveLength(quiz.length);
      await expect(study.send('quiz', { answers: answers.slice(1) })).rejects.toThrow(
        'one answer per question',
      );
      await expect(study.send('quiz', { answers: answers.map(() => -1) })).rejects.toThrow(
        'one answer per question',
      );
      expect((await view()).reportAvailable).toBe(false);
      await study.send('quiz', {
        answers: quiz.map((question) => (question.answer + 1) % question.options.length),
      });
      const retry = await view();
      expect(retry.reportAvailable).toBe(false);
      expect(retry.questions.every((question) => question.feedback?.passed === false)).toBe(true);
      expect(retry.conversation?.some((entry) => entry.quizClosingId)).toBe(false);
      const command = {
        id: randomUUID(),
        type: 'quiz',
        answers,
        revision: (await view()).revision,
      };
      const current = await store.get(study.id, principal.ownerId);
      mocked.missing.add(current.environment_id!);
      const documents = new PgDocumentStore<
        import('@/lib/types/stage').Scene,
        import('@/lib/types/stage').Stage
      >(pool, { withTransaction: (fn) => store.transaction(fn) });
      await documents.saveDocument({
        stage: { id: current.stage_id, name: 'Archive recap', createdAt: 1, updatedAt: 1 },
        scenes: [],
      });
      await claimStageMeta(pool, current.stage_id, principal.ownerId);
      const allocations = mocked.creates.length;
      const offline = vi
        .spyOn(SandboxService, 'forOwner')
        .mockRejectedValue(new SandboxError('SANDBOX_DISABLED', 503, 'Sandboxes disabled.'));
      try {
        expect((await openStudy(principal, current.stage_id, current.scene_id)).id).toBe(study.id);
        await commandStudy(principal, study.id, command);
        await commandStudy(principal, study.id, command);
        expect(offline).not.toHaveBeenCalled();
      } finally {
        offline.mockRestore();
      }
      const finalView = await view();
      expect(mocked.creates).toHaveLength(allocations);
      expect(finalView.reportAvailable).toBe(true);
      expect(finalView.completedFilesAvailable).toBe(true);
      const closing = finalView.conversation?.filter((entry) => entry.quizClosingId === command.id);
      expect(closing).toHaveLength(1);
      expect(closing?.[0]).toMatchObject({
        speaker: 'mentor',
        currentStage: true,
        status: 'succeeded',
        parts: [
          { kind: 'text', text: expect.stringContaining(`(${answers.length}/${answers.length})`) },
        ],
      });
      const mentor = finalView.conversationHistory!.find((source) => source.role === 'mentor')!;
      const { conversationPage } = await import('@/lib/server/pbl-v3/conversation-page');
      const history = await conversationPage(
        principal,
        new URLSearchParams({
          id: study.id,
          sessionId: mentor.sessionId,
          through: String(mentor.through),
        }),
      );
      expect(
        history.conversation.filter((entry) => entry.quizClosingId === command.id),
      ).toHaveLength(1);
      const report = await learningEvidence(principal, study.id);
      expect(report.outcomes?.[0]).toMatchObject({
        tests: 'passed',
        recapStatus: 'delivered',
        reflected: false,
        quiz: { attempt: 2, score: quiz.length, total: quiz.length },
      });
      expect(report.summary?.skills.map((skill) => skill.id)).not.toContain('reflection');
      // A ready report written before delivery was shown can reopen with its saved analysis.
      const analysis = { status: 'ready', findings: [], omitted: false, canRetry: false };
      const cached = {
        ...report,
        journey: undefined,
        analysis,
        outcomes: report.outcomes!.map(({ recapStatus: _, ...outcome }) => outcome),
      };
      await pool.query(
        `INSERT INTO pbl_v3_reports(study_id, completion_revision, attempt, status, document)
         VALUES ($1, $2, $3, 'ready', $4)`,
        [study.id, report.revision, randomUUID(), cached],
      );
      const reopened = await learningReport(principal, study.id);
      expect(reopened.journey).toBe('four-stage');
      expect(reopened.outcomes).toEqual(report.outcomes);
      expect(reopened.analysis).toEqual(analysis);
      expect(report.facts).toMatchObject({ testRuns: 5, quizAttempts: 2, learnerTurns: 3 });
      expect(report.summary?.totalSteps).toBe(4);
    });

    it('carries tested files and an incremental plan through the first quiz, environment replacement and final recap', async () => {
      const lab = installedProject({ id: 'greeting-python-lab', version: '1.2.0' });
      const imported = validateProjectPackage(packageBuiltin(lab)).project;
      const selection = vi.spyOn(catalog, 'installedProject').mockReturnValue(imported);
      onTestFinished(() => selection.mockRestore());
      const study = await freshStudy(fourStageStudyProject(imported));
      onTestFinished(() => releasePreparationFixtures([study.id]));
      let plan = GREETING_PLAN;
      for (const [index, milestone] of imported.definition.milestones.entries()) {
        const opened = await enterStep(study.id, [
          textResponse('Here is the goal and what you need to implement.'),
        ]);
        expect(opened.session.status, opened.session.error).toBe('succeeded');
        const learn = await learningView(principal, study.id);
        expect(learn.state.position).toMatchObject({ milestoneId: milestone.id, stageIndex: 0 });
        for (const decision of learn.decisions) {
          await study.send('decide', {
            decisionId: decision.id,
            chosen: decision.options[0]!.id,
            rationale: 'It expresses the output directly.',
          });
        }
        await study.send('next');
        if (index) plan += '\n## Normalize\nTrim the surrounding whitespace.';
        const planned = await enterStep(study.id, [
          readResponse('PLAN.md'),
          toolResponse([await writeCall(study.id, 'PLAN.md', plan)]),
          textResponse('I saved the implementation plan.'),
        ]);
        expect(planned.session.status, planned.session.error).toBe('succeeded');
        await study.send('next', { expectedHash: digest(plan) });
        const code = index
          ? 'def greet(name):\n    return f"Hello, {name.strip()}!"\n'
          : GREETING_CODE;
        const coded = await enterStep(study.id, [
          readResponse('src/greeting.py'),
          toolResponse([await writeCall(study.id, 'src/greeting.py', code)]),
          textResponse('The implementation is saved in src/greeting.py.'),
        ]);
        expect(coded.session.status, coded.session.error).toBe('succeeded');
        if (index === 0) {
          await study.send('save', {
            path: 'src/greeting.py',
            text: 'def greet(name):\n    return "wrong"\n',
            expectedHash: digest(code),
          });
          await study.send('evaluate');
          await maintainStudy(store, study.id, principal.ownerId);
          const failure = (await collectedFor(study.id)).tests!;
          expect(failure.status).toBe('failed');
          expect((await agents.getSession(coded.sessionId))?.status).toBe('succeeded');
          await study.send('repair', { evaluationId: failure.id });
          expect((await agents.getSession(coded.sessionId))?.status).toBe('queued');
          const repaired = await runTurn(coded.sessionId, [
            readResponse('src/greeting.py'),
            toolResponse([await writeCall(study.id, 'src/greeting.py', code)]),
            textResponse('I fixed the implementation. Please rerun the tests.'),
          ]);
          expect(repaired.session.status, repaired.session.error).toBe('succeeded');
        }
        await study.send('evaluate');
        await study.send('collect');
        expect((await collectedFor(study.id)).tests?.status).toBe('passed');
        await study.send('next');
        await enterStep(study.id, [
          textResponse('Your implementation passed the formal checks. Try the quiz.'),
        ]);
        if (index) {
          await chatTurn(study.id, 'Why do we keep the earlier tests?', [
            textResponse('They protect the original behavior.'),
          ]);
        }
        const answers = milestone.quiz.map((question) => question.answer);
        if (!index) {
          // A cleared role binding must not discard the score or start the recap again.
          await pool.query("DELETE FROM pbl_v3_roles WHERE study_id=$1 AND role='mentor'", [
            study.id,
          ]);
          expect(await learningView(principal, study.id)).toMatchObject({
            needsOpening: false,
            actions: ['chat', 'quiz'],
          });
        }
        await study.send('quiz', { answers, uiLocale: 'zh-CN' });
        const graded = await learningView(principal, study.id);
        if (index === 0) {
          expect(graded.reportAvailable).toBe(false);
          expect(graded.state.position).toMatchObject({ milestoneIndex: 0, stageIndex: 3 });
          expect(graded.needsOpening).toBe(false);
          expect(graded.questions.every((question) => question.feedback?.passed)).toBe(true);
          expect(graded.actions).toEqual(['chat', 'next']);
          expect(graded.conversation?.at(-1)).toMatchObject({
            speaker: 'mentor',
            currentStage: true,
            parts: [
              {
                kind: 'text',
                text: zhCN.pblV3.completion.quizMilestone
                  .replace('{{score}}', String(answers.length))
                  .replace('{{total}}', String(answers.length)),
              },
            ],
          });
          await expect(study.send('quiz', { answers })).rejects.toThrow('not available');
          await ensureRuntimeCommandSchema(pool);
          const row = await store.get(study.id, principal.ownerId);
          await registerStudyCourse(row.stage_id);
          await ageStudy(study.id);
          await maintainStudy(store, study.id, principal.ownerId);
          const expired = await learningView(principal, study.id, {
            passive: true,
            checkHealth: true,
          });
          expect(expired.environment?.state).toBe('destroyed');
          const { submitStudyAction } = await import('@/lib/server/pbl-v3/study-service');
          await submitStudyAction(principal, study.id, {
            id: randomUUID(),
            type: 'next',
            revision: expired.revision,
          });
          const next = await learningView(principal, study.id);
          expect(next.busy).toBe(false);
          expect(studySnapshot(next).view.actions).toContain('prepare');
          expect(next.state.position).toMatchObject({ milestoneIndex: 1, stageIndex: 0 });
          expect(
            next.conversation?.some(
              (entry) => entry.speaker === 'mentor' && entry.quizClosingId && !entry.currentStage,
            ),
          ).toBe(true);
          await study.send('prepare');
          const restored = await store.get(study.id, principal.ownerId);
          expect(studySnapshot(await learningView(principal, study.id)).view.actions).toContain(
            'begin',
          );
          expect(restored.environment_id).not.toBe(next.environmentId);
          expect(restored.state.position).toMatchObject({ milestoneIndex: 1, stageIndex: 0 });
          expect(restored.state.collected[milestone.id]?.quiz?.passed).toBe(true);
          const service = await SandboxService.forOwner(principal);
          expect(await service.readText(restored.environment_id!, 'PLAN.md')).toBe(plan);
          expect(await service.readText(restored.environment_id!, 'src/greeting.py')).toBe(code);
        } else {
          expect(graded.reportAvailable).toBe(true);
          const report = await learningEvidence(principal, study.id);
          expect(report.summary?.totalSteps).toBe(8);
          expect(
            report.outcomes?.map(({ recapStatus, reflected }) => ({ recapStatus, reflected })),
          ).toEqual([
            { recapStatus: 'delivered', reflected: false },
            { recapStatus: 'discussed', reflected: true },
          ]);
          expect(
            report.summary?.skills.find((skill) => skill.id === 'reflection')?.milestoneIds,
          ).toEqual([milestone.id]);
        }
      }
    });
  });

  describe('host-driven teaching flow', () => {
    it('opens a teaching step with an ordinary reply and lets the learner leave without a word', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const before = await learningView(principal, study.id);
      expect(before.needsOpening).toBe(true);
      expect(before.actions).not.toContain('next');
      await expect(study.send('next')).rejects.toThrow('not available');
      expect((await collectedFor(study.id)).openedStages ?? []).toEqual([]);

      const reply = 'A parameter receives a value. return hands a value back to the caller.';
      const opened = await enterStep(study.id, [textResponse(reply)]);
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      expect(opened.requests).toHaveLength(1);
      expect(opened.unused).toBe(0);
      expect(await storedReplies(opened.sessionId)).toEqual([reply]);

      // The host recorded the delivered opening; no learner input was created for it.
      expect((await collectedFor(study.id)).openedStages).toEqual([0]);
      expect((await collectedFor(study.id)).teachingCompleted).not.toBe(true);
      expect(
        (await orchestrationEvents(study.id)).filter((event) => event.type === 'stage.opened'),
      ).toEqual([{ type: 'stage.opened', milestoneId: 'greeting', stageIndex: 0 }]);
      expect(
        (await agents.readEventsAfter(opened.sessionId, 0, 1000))
          .filter((event) => event.type === 'user_message')
          .map((event) => event.data),
      ).toMatchObject([{ pblOpening: true }]);
      const view = await learningView(principal, study.id);
      expect(view.actions).toEqual(expect.arrayContaining(['chat', 'next']));
      expect(view.needsOpening).toBe(false);
      expect(view.conversation!.some((entry) => entry.speaker === 'user')).toBe(false);
      expect(view.messages).toEqual([{ role: 'assistant', text: reply }]);

      await study.send('next');
      const row = await store.get(study.id, principal.ownerId);
      expect(row.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex: 1 });
      expect(row.state.collected.greeting).toMatchObject({
        teachingCompleted: true,
        openedStages: [0],
      });
      expect(row.state.milestones[0]!.completedStageIndexes).toEqual([0]);
      expect((await orchestrationEvents(study.id)).slice(-4)).toEqual([
        { type: 'stage.opened', milestoneId: 'greeting', stageIndex: 0 },
        { type: 'teaching.completed', milestoneId: 'greeting' },
        { type: 'stage.completed', milestoneId: 'greeting', stageIndex: 0 },
        { type: 'stage.entered', milestoneId: 'greeting', stageIndex: 1, stageKind: 'dialogue' },
      ]);
      expect((await learningView(principal, study.id)).stage.kind).toBe('dialogue');
    });
    it('answers follow-up questions without moving the step, then leaves on the button', async () => {
      const study = await freshTeachingStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const opened = await store.get(study.id, principal.ownerId);
      const question = 'Why does print not give the value back?';
      const answer = 'print only shows text on screen; the caller receives nothing from it.';
      const turn = await chatTurn(study.id, question, [textResponse(answer)]);
      expect(turn.sessionId).toBe(study.sessionId);
      expect(turn.session.status, turn.session.error).toBe('succeeded');
      // One learner message without tool calls costs exactly one provider request.
      expect(turn.requests).toHaveLength(1);
      expect(turn.unused).toBe(0);
      expect(retainedRequestMessages(turn.requests[0]!).at(-1)).toEqual({
        role: 'user',
        content: question,
      });
      expect(requestHostState(turn.requests[0]!)).toContain('"startedBy":"learner_message"');
      expect(requestHostState(turn.requests[0]!)).not.toContain('Runtime continuation:');
      expect(turn.thinking[0]).toEqual({ mode: 'enabled', effort: 'low', level: 'low' });
      const after = await store.get(study.id, principal.ownerId);
      expect(after.state).toEqual(opened.state);
      expect(
        (await orchestrationEvents(study.id)).filter((event) => event.type === 'stage.opened'),
      ).toHaveLength(1);
      expect((await agents.listUserMessages(study.sessionId)).map(({ text }) => text)).toEqual([
        expect.stringContaining('System stage entry'),
        question,
      ]);
      expect((await storedReplies(study.sessionId)).at(-1)).toBe(answer);
      const view = await learningView(principal, study.id);
      expect(view.messages.slice(-2)).toEqual([
        { role: 'user', text: question },
        { role: 'assistant', text: answer },
      ]);
      expect(view.actions).toContain('next');
      await study.send('next');
      expect((await store.get(study.id, principal.ownerId)).state.position.stageIndex).toBe(1);
    });
    it.each(['failed', 'cancelled'] as const)(
      'offers no exit while the opening turn is %s, and offers it once a retry delivers',
      async (outcome) => {
        const study = await freshStudy();
        onTestFinished(() => releasePreparationFixtures([study.id]));
        if (outcome === 'cancelled')
          mocked.beforeModelFrames = async () => {
            mocked.beforeModelFrames = undefined;
            await study.send('cancel');
          };
        onTestFinished(() => {
          mocked.beforeModelFrames = undefined;
        });
        const first = await enterStep(study.id, [
          outcome === 'failed'
            ? [{ type: 'error', error: new Error('provider unavailable') }]
            : textResponse('An opening the learner stopped.'),
        ]);
        expect(first.session.status).toBe(outcome);
        expect((await collectedFor(study.id)).openedStages ?? []).toEqual([]);
        expect(
          (await orchestrationEvents(study.id)).some((event) => event.type === 'stage.opened'),
        ).toBe(false);
        const stopped = await learningView(principal, study.id);
        expect(stopped.actions).not.toContain('next');
        expect(stopped.roleRun).toMatchObject({ status: outcome, canRetry: true });
        await expect(study.send('next')).rejects.toThrow('not available');
        const inputs = await agents.listUserMessages(first.sessionId);
        expect(inputs).toHaveLength(1);

        expect(await study.send('retry')).toEqual({ sessionId: first.sessionId });
        const retried = await runTurn(first.sessionId, [textResponse('The opening, delivered.')]);
        expect(retried.session.status, retried.session.error).toBe('succeeded');
        // A failed request is asked again. A reply that had fully reached the learner before
        // the stop is recorded as the opening; the tutor does not say it a second time.
        expect(retried.requests).toHaveLength(outcome === 'failed' ? 1 : 0);
        expect((await storedReplies(first.sessionId)).filter(Boolean)).toEqual([
          outcome === 'failed' ? 'The opening, delivered.' : 'An opening the learner stopped.',
        ]);
        // Retrying reuses the host's wakeup; it is neither a new input nor learner feedback.
        expect(await agents.listUserMessages(first.sessionId)).toEqual(inputs);
        expect((await collectedFor(study.id)).openedStages).toEqual([0]);
        expect(
          (await orchestrationEvents(study.id)).filter((event) => event.type === 'stage.opened'),
        ).toHaveLength(1);
        const view = await learningView(principal, study.id);
        expect(view.actions).toContain('next');
        expect(view.roleRun).toMatchObject({ status: 'succeeded', canRetry: false });
        await study.send('next');
        expect((await store.get(study.id, principal.ownerId)).state.position.stageIndex).toBe(1);
      },
    );
    it('continues an empty reply once, with a request-only instruction and no invented input', async () => {
      const study = await freshTeachingStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const question = 'Can you say that again more simply?';
      const answer = 'A function takes something in and hands something back.';
      const turn = await chatTurn(study.id, question, [emptyResponse(), textResponse(answer)]);
      expect(turn.session.status, turn.session.error).toBe('succeeded');
      expect(turn.requests).toHaveLength(2);
      expect(turn.unused).toBe(0);
      expect(requestHostState(turn.requests[0]!)).not.toContain('Runtime continuation:');
      const continued = requestHostState(turn.requests[1]!);
      expect(continued).toContain(
        'Runtime continuation: your previous attempt at this turn ended without any text for the learner.',
      );
      // Nothing was shown, so nothing is quoted back as already delivered.
      expect(continued).not.toContain('Already shown to the learner');
      // The instruction rides in the wire-only tail; the learner's message stays the last real frame.
      expect(retainedRequestMessages(turn.requests[1]!).at(-1)).toEqual({
        role: 'user',
        content: question,
      });
      expect(
        retainedRequestMessages(turn.requests[1]!).filter((message) => message.role === 'user'),
      ).toHaveLength(2);
      expect((await agents.listUserMessages(study.sessionId)).map(({ text }) => text)).toEqual([
        expect.stringContaining('System stage entry'),
        question,
      ]);
      const view = await learningView(principal, study.id);
      expect(view.messages.slice(-2)).toEqual([
        { role: 'user', text: question },
        { role: 'assistant', text: answer },
      ]);
      expect(JSON.stringify(view.conversation)).not.toContain('Runtime continuation');
    });
    it('fails a turn that stays empty after its one continuation and keeps the input for retry', async () => {
      const study = await freshTeachingStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const before = await store.get(study.id, principal.ownerId);
      const question = 'What is a return value?';
      const turn = await chatTurn(study.id, question, [
        emptyResponse(),
        emptyResponse(),
        textResponse('A third pass the runner must not ask for.'),
      ]);
      expect(turn.requests).toHaveLength(2);
      expect(turn.unused).toBe(1);
      expect(turn.session.status).toBe('failed');
      expect(turn.session.error).toContain('without a reply for the learner');
      const inputs = await agents.listUserMessages(study.sessionId);
      expect(inputs.map(({ text }) => text)).toEqual([
        expect.stringContaining('System stage entry'),
        question,
      ]);
      const failed = await learningView(principal, study.id);
      expect(failed.roleRun).toMatchObject({
        status: 'failed',
        failure: 'incomplete',
        canRetry: true,
      });
      expect(failed.messages.at(-1)).toEqual({ role: 'user', text: question });
      // The earlier opening still stands: a failed follow-up does not take the exit away.
      expect(failed.actions).toContain('next');
      expect((await store.get(study.id, principal.ownerId)).state).toEqual(before.state);

      await study.send('retry');
      const answer = 'It is the value a function hands back to whoever called it.';
      const retried = await runTurn(study.sessionId, [textResponse(answer)]);
      expect(retried.session.status, retried.session.error).toBe('succeeded');
      expect(retried.requests).toHaveLength(1);
      expect(await agents.listUserMessages(study.sessionId)).toEqual(inputs);
      expect(retainedRequestMessages(retried.requests[0]!).at(-1)).toEqual({
        role: 'user',
        content: question,
      });
      expect((await learningView(principal, study.id)).messages.slice(-2)).toEqual([
        { role: 'user', text: question },
        { role: 'assistant', text: answer },
      ]);
    });
    it('continues a planning opening that only talked until PLAN.md is written, then records the accepted plan on exit', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 2);
      const entered = await learningView(principal, study.id);
      expect(entered.stage).toMatchObject({ kind: 'produce', writes: 'plan' });
      expect(entered.actions).not.toContain('next');
      const service = await SandboxService.forOwner(principal);
      const environmentId = (await store.get(study.id, principal.ownerId)).environment_id!;
      expect(await service.checkpoint(environmentId)).toBeNull();

      const promise = 'I will draft a short plan from your choice.';
      const plan = 'Return the greeting with an f-string, then compare the returned text.';
      const closing = 'The plan is in PLAN.md. Read it and change anything you like.';
      const opened = await enterStep(study.id, [
        textResponse(promise),
        readResponse('PLAN.md'),
        toolResponse([await writeCall(study.id, 'PLAN.md', plan)]),
        textResponse(closing),
      ]);
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      expect(opened.requests).toHaveLength(4);
      expect(opened.unused).toBe(0);
      expect(requestHostState(opened.requests[0]!)).not.toContain('Runtime continuation:');
      const continued = requestHostState(opened.requests[1]!);
      expect(continued).toContain(
        'Runtime continuation: your reply already contains an explanation, but PLAN.md has not been written in this step yet.',
      );
      // What the learner already read is quoted back, so it is not said twice.
      expect(continued).toContain('Already shown to the learner in this same turn');
      expect(continued).toContain(JSON.stringify(promise));
      expect(retainedRequestMessages(opened.requests[1]!).at(-1)?.role).not.toBe('assistant');
      expect((await storedReplies(opened.sessionId)).filter(Boolean)).toEqual([promise, closing]);
      expect(await service.readText(environmentId, 'PLAN.md')).toBe(plan);
      expect(await evidenceOf(study.id, 'file-edit')).toMatchObject([
        {
          actor: 'planner',
          milestone_id: 'greeting',
          stage_index: 2,
          detail: { path: 'PLAN.md', text: plan, previousHash: digest('') },
        },
      ]);
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2]);
      expect((await collectedFor(study.id)).plan).toBeNull();
      expect(
        (await orchestrationEvents(study.id)).filter((event) => event.type === 'stage.opened'),
      ).toEqual([
        { type: 'stage.opened', milestoneId: 'greeting', stageIndex: 0 },
        { type: 'stage.opened', milestoneId: 'greeting', stageIndex: 2 },
      ]);
      expect((await learningView(principal, study.id)).actions).toEqual(
        expect.arrayContaining(['chat', 'edit', 'next']),
      );

      // The exit accepts what is on disk, so an emptied plan cannot be accepted.
      await study.send('save', { path: 'PLAN.md', text: '', expectedHash: digest(plan) });
      await expect(study.send('next')).rejects.toThrow('PLAN.md must contain');
      const revised = plan + '\nI will also try the name Lin.';
      await study.send('save', { path: 'PLAN.md', text: revised, expectedHash: digest('') });
      expect((await store.get(study.id, principal.ownerId)).state.position.stageIndex).toBe(2);

      await study.send('next');
      const files = { 'PLAN.md': revised, 'greeting.py': project.files['greeting.py']! };
      const fingerprint = filesFingerprint(files);
      const row = await store.get(study.id, principal.ownerId);
      expect(row.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex: 3 });
      expect(row.state.collected.greeting).toMatchObject({
        plan: {
          kind: 'plan',
          milestoneId: 'greeting',
          revision: 0,
          contentHash: digest(revised),
          contentLength: revised.length,
          workspaceRevisionId: fingerprint,
        },
        planReviewCompleted: true,
        openedStages: [0, 2],
      });
      expect((await orchestrationEvents(study.id)).slice(-4)).toEqual([
        {
          type: 'artifact.recorded',
          artifact: row.state.collected.greeting!.plan,
          content: revised,
        },
        { type: 'artifact.review.completed', milestoneId: 'greeting', artifactKind: 'plan' },
        { type: 'stage.completed', milestoneId: 'greeting', stageIndex: 2 },
        { type: 'stage.entered', milestoneId: 'greeting', stageIndex: 3, stageKind: 'produce' },
      ]);
      expect(await evidenceOf(study.id, 'artifact')).toEqual([
        {
          actor: 'planner',
          milestone_id: 'greeting',
          stage_index: 2,
          detail: { artifactKind: 'plan', files, fingerprint },
        },
      ]);
      // The accepted version is restorable: the checkpoint was saved before the step was left.
      expect(await service.checkpoint(environmentId)).toMatchObject({ revision: 1 });
      expect(row.environment_recovery?.savedPosition).toEqual({
        revision: 1,
        milestoneIndex: 0,
        stageIndex: 2,
        fingerprint,
      });
      expect(row.workspace_dirty_at).toBeNull();
      const coding = await learningView(principal, study.id);
      expect(coding.stage).toMatchObject({ kind: 'produce', writes: 'code' });
      expect(coding.needsOpening).toBe(true);
      expect(studySnapshot(coding).view.actions).toContain('begin');
      expect(coding.actions).not.toContain('next');
    });
    it('opens a planning step whose plan was written in the continuation without further words', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 2);
      const promise = 'I will write the plan from your choice.';
      const plan = 'Build the greeting with an f-string and return it.';
      const opened = await enterStep(study.id, [
        textResponse(promise),
        readResponse('PLAN.md'),
        toolResponse([await writeCall(study.id, 'PLAN.md', plan)]),
        emptyResponse(),
        textResponse('A further pass the runner must not ask for.'),
      ]);
      // The continuation takes the first reply out of the request view. The learner read it
      // all the same, so it is this turn's reply and the written plan opens the step.
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      expect(opened.requests).toHaveLength(4);
      expect(opened.unused).toBe(1);
      expect((await storedReplies(opened.sessionId)).filter(Boolean)).toEqual([promise]);
      expect(
        await (
          await SandboxService.forOwner(principal)
        ).readText((await store.get(study.id, principal.ownerId)).environment_id!, 'PLAN.md'),
      ).toBe(plan);
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2]);
      const view = await learningView(principal, study.id);
      expect(view.actions).toContain('next');
      expect(view.roleRun).toMatchObject({ status: 'succeeded', canRetry: false });
      expect(view.messages.at(-1)).toEqual({ role: 'assistant', text: promise });
    });
    it('never reports a planning opening as done while its tutor has not written, and opens the step once a reply follows a saved plan', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 2);
      const opened = await enterStep(study.id, [
        textResponse('Let us think about the plan together.'),
        textResponse('Tell me how you would like to build it.'),
        textResponse('A third pass the runner must not ask for.'),
      ]);
      // Both replies stand, but an opening that saved no plan leaves the step with no exit:
      // the turn is reported as unfinished, so the learner can retry it.
      expect(opened.session.status).toBe('failed');
      expect(opened.session.error).toContain('without recording its progress');
      expect((await learningView(principal, study.id)).roleRun).toMatchObject({
        status: 'failed',
        failure: 'unavailable',
        canRetry: true,
      });
      expect(opened.requests).toHaveLength(2);
      expect(opened.unused).toBe(1);
      expect(await evidenceOf(study.id, 'file-edit')).toEqual([]);
      expect((await collectedFor(study.id)).openedStages).toEqual([0]);
      expect((await learningView(principal, study.id)).actions).not.toContain('next');
      await expect(study.send('next')).rejects.toThrow('not available');

      const own = 'My plan: build the text with an f-string and return it.';
      await study.send('save', { path: 'PLAN.md', text: own, expectedHash: digest('') });
      expect(await evidenceOf(study.id, 'file-edit')).toMatchObject([
        { actor: 'learner', stage_index: 2, detail: { path: 'PLAN.md', text: own } },
      ]);
      const reply = await chatTurn(study.id, 'I wrote my own plan. Is it fine?', [
        textResponse('Yes. It names the method and what comes back.'),
      ]);
      expect(reply.session.status, reply.session.error).toBe('succeeded');
      // A follow-up is not an opening turn: it is never pushed to write the file itself.
      expect(reply.requests).toHaveLength(1);
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2]);
      expect((await learningView(principal, study.id)).actions).toContain('next');
      await study.send('next');
      expect((await collectedFor(study.id)).plan).toMatchObject({
        contentHash: digest(own),
        revision: 0,
      });
      expect((await store.get(study.id, principal.ownerId)).state.position.stageIndex).toBe(3);
    });
    it('refuses to leave coding with a changed plan or unchanged code, then records the accepted code', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 3);
      const environmentId = (await store.get(study.id, principal.ownerId)).environment_id!;
      const starter = project.files['greeting.py']!;
      const planned = (await collectedFor(study.id)).plan!;
      expect(planned.workspaceRevisionId).toBe(
        filesFingerprint({ 'PLAN.md': GREETING_PLAN, 'greeting.py': starter }),
      );
      const opened = await enterStep(study.id, [
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', GREETING_CODE)]),
        textResponse('greeting.py now returns the greeting. Try reading line 2.'),
      ]);
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      // The artifact was written before the reply, so no continuation was needed.
      expect(opened.requests).toHaveLength(3);
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2, 3]);
      expect((await evidenceOf(study.id, 'file-edit')).at(-1)).toMatchObject({
        actor: 'coder',
        stage_index: 3,
        detail: { path: 'greeting.py', text: GREETING_CODE, previousHash: digest(starter) },
      });
      const ready = await store.get(study.id, principal.ownerId);
      expect((await learningView(principal, study.id)).actions).toContain('next');

      // Coding implements the accepted plan. A terminal edit to PLAN.md is a different agreement.
      await writeFile(join(mocked.root, environmentId, 'PLAN.md'), 'Print the greeting instead.');
      await expect(study.send('next')).rejects.toMatchObject({
        status: 409,
        reason: 'PBL_EXIT_PLAN_CHANGED',
      });
      await writeFile(join(mocked.root, environmentId, 'PLAN.md'), GREETING_PLAN);
      // Files put back exactly as they stood when the plan was accepted are not new work.
      await writeFile(join(mocked.root, environmentId, 'greeting.py'), starter);
      await expect(study.send('next')).rejects.toMatchObject({
        status: 409,
        reason: 'PBL_EXIT_ARTIFACT_UNCHANGED',
      });
      await writeFile(join(mocked.root, environmentId, 'greeting.py'), GREETING_CODE);
      const refused = await store.get(study.id, principal.ownerId);
      expect(refused.state).toEqual(ready.state);
      expect(await evidenceOf(study.id, 'artifact')).toHaveLength(1);

      await study.send('next');
      const files = { 'PLAN.md': GREETING_PLAN, 'greeting.py': GREETING_CODE };
      const fingerprint = filesFingerprint(files);
      const row = await store.get(study.id, principal.ownerId);
      expect(row.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex: 4 });
      expect(stageFor(row)).toEqual({ kind: 'check', checker: 'tests' });
      expect(row.state.collected.greeting).toMatchObject({
        plan: planned,
        planReviewCompleted: true,
        code: {
          kind: 'code',
          milestoneId: 'greeting',
          revision: 0,
          value: 'Reviewed sandbox files',
          workspaceRevisionId: fingerprint,
        },
        codeReviewCompleted: true,
      });
      expect((await orchestrationEvents(study.id)).slice(-4)).toEqual([
        {
          type: 'artifact.recorded',
          artifact: row.state.collected.greeting!.code,
          changedPaths: ['greeting.py'],
        },
        { type: 'artifact.review.completed', milestoneId: 'greeting', artifactKind: 'code' },
        { type: 'stage.completed', milestoneId: 'greeting', stageIndex: 3 },
        { type: 'stage.entered', milestoneId: 'greeting', stageIndex: 4, stageKind: 'check' },
      ]);
      expect((await evidenceOf(study.id, 'artifact')).at(-1)).toEqual({
        actor: 'coder',
        milestone_id: 'greeting',
        stage_index: 3,
        detail: { artifactKind: 'code', files, fingerprint },
      });
      expect(
        await (await SandboxService.forOwner(principal)).checkpoint(environmentId),
      ).toMatchObject({ revision: 2 });
      expect((await learningView(principal, study.id)).actions).toEqual(['evaluate']);
    });
    it('gives each producing role only its own files, and records every change it makes', async (ctx) => {
      // The workspace file runner needs directory handles, which Windows Python lacks.
      if (onWindows) return ctx.skip();
      const plan = `## Format\n\n${GREETING_PLAN}\n\n## Check\n\nVerify the greeting.`;
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 2);
      const original = studyId;
      studyId = study.id;
      onTestFinished(() => {
        studyId = original;
      });
      const value = (result: Awaited<ReturnType<typeof invoke>>) =>
        JSON.parse((result.content[0] as { text: string }).text);
      const starter = project.files['greeting.py']!;
      await runTools('Please draft the plan.', async (config) => {
        expect([...config.allowedToolNames]).toEqual([
          'set_response_language',
          'read_file',
          'write_file',
        ]);
        // The planner reads and writes the plan, and nothing else in the project.
        await expect(invoke(config, 'read_file', { path: 'greeting.py' })).rejects.toThrow(
          'outside the learning project',
        );
        await expect(
          invoke(config, 'write_file', {
            path: 'greeting.py',
            text: GREETING_CODE,
            expectedHash: digest(starter),
          }),
        ).rejects.toThrow('This role cannot write that file.');
        expect(value(await invoke(config, 'read_file', { path: 'PLAN.md' }))).toEqual({
          path: 'PLAN.md',
          text: '',
          hash: digest(''),
          reviewLink: '#pbl-file=PLAN.md',
          lineCount: 1,
        });
        expect(
          value(
            await invoke(config, 'write_file', {
              path: 'PLAN.md',
              text: plan,
              expectedHash: digest(''),
            }),
          ),
        ).toMatchObject({
          written: true,
          changed: true,
          hash: digest(plan),
          sectionLinks: [
            { heading: '## Format', reviewLink: '#pbl-file=PLAN.md&line=1&end=3' },
            { heading: '## Check', reviewLink: '#pbl-file=PLAN.md&line=5&end=7' },
          ],
        });
      });
      // Tool work without a delivered reply opens nothing; the learner's own message is answered next.
      expect((await collectedFor(study.id)).openedStages).toEqual([0]);
      const planned = await chatTurn(study.id, 'Is the plan ready?', [
        textResponse('Yes, it is in PLAN.md.'),
      ]);
      expect(planned.session.status, planned.session.error).toBe('succeeded');
      await study.send('next');

      await runTools('Please implement it and add a helper.', async (config) => {
        expect([...config.allowedToolNames]).toEqual([
          'set_response_language',
          'read_file',
          'write_file',
          'list_files',
          'manage_file',
        ]);
        expect(value(await invoke(config, 'read_file', { path: 'greeting.py' }))).toMatchObject({
          text: starter,
          hash: digest(starter),
          reviewLink: '#pbl-file=greeting.py',
        });
        await expect(
          invoke(config, 'write_file', {
            path: 'greeting.py',
            text: GREETING_CODE,
            expectedHash: digest('a version nobody saved'),
          }),
        ).rejects.toThrow('read_file');
        const written = value(
          await invoke(config, 'write_file', {
            path: 'greeting.py',
            text: GREETING_CODE,
            expectedHash: digest(starter),
          }),
        );
        expect(written).toMatchObject({
          written: true,
          changed: true,
          hash: digest(GREETING_CODE),
        });
        // The lines an edit touched are returned for the editor's change marks.
        expect(written.changes.length).toBeGreaterThan(0);
        // Saving the same text again is no new version of the workspace.
        const before = await store.get(study.id, principal.ownerId);
        expect(
          value(
            await invoke(config, 'write_file', {
              path: 'greeting.py',
              text: GREETING_CODE,
              expectedHash: digest(GREETING_CODE),
            }),
          ),
        ).toMatchObject({ written: true, changed: false });
        expect((await store.get(study.id, principal.ownerId)).revision).toBe(before.revision);
        await invoke(config, 'manage_file', {
          action: 'create',
          path: 'src/helper.py',
          text: '# helper',
        });
        expect(value(await invoke(config, 'list_files')).files).toEqual([
          'PLAN.md',
          'greeting.py',
          'src/helper.py',
        ]);
        await invoke(config, 'manage_file', {
          action: 'rename',
          path: 'src/helper.py',
          destination: 'src/moved.py',
          expectedHash: digest('# helper'),
        });
        // The accepted plan is not the coder's to replace or remove.
        await expect(
          invoke(config, 'write_file', {
            path: 'PLAN.md',
            text: 'A different plan.',
            expectedHash: digest(plan),
          }),
        ).rejects.toThrow('This role cannot write that file.');
        await expect(
          invoke(config, 'manage_file', {
            action: 'delete',
            path: 'PLAN.md',
            expectedHash: digest(plan),
          }),
        ).rejects.toThrow('read-only');
        await invoke(config, 'manage_file', {
          action: 'delete',
          path: 'src/moved.py',
          expectedHash: digest('# helper'),
        });
        expect(value(await invoke(config, 'list_files')).files).toEqual(['PLAN.md', 'greeting.py']);
      });
      expect(
        (await evidenceOf(study.id, 'file-edit')).map((entry) => [
          entry.actor,
          entry.stage_index,
          entry.detail.action ?? 'write',
          entry.detail.path,
        ]),
      ).toEqual([
        ['planner', 2, 'write', 'PLAN.md'],
        ['coder', 3, 'write', 'greeting.py'],
        ['coder', 3, 'create', 'src/helper.py'],
        ['coder', 3, 'rename', 'src/helper.py'],
        ['coder', 3, 'delete', 'src/moved.py'],
      ]);
      expect((await collectedFor(study.id)).plan).toMatchObject({
        contentHash: digest(plan),
      });
    });
    it('answers a message posted through the generic agent API as a turn, never as progress', async () => {
      const study = await freshTeachingStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const before = await store.get(study.id, principal.ownerId);
      await agents.postUserMessage(
        study.sessionId,
        { text: 'I still have a question.' },
        { expectedOwnerId: principal.ownerId },
      );
      const turn = await runTurn(study.sessionId, [textResponse('Ask away.')]);
      expect(turn.session.status, turn.session.error).toBe('succeeded');
      expect(turn.requests).toHaveLength(1);
      const after = await store.get(study.id, principal.ownerId);
      expect(after.state).toEqual(before.state);
      expect((await learningView(principal, study.id)).actions).toContain('next');
    });
    it('requires a successful build of the current files before leaving a coding step that builds', async () => {
      const lab = installedProject({ id: 'greeting-python-lab', version: '1.2.0' });
      const study = await freshStudy(lab);
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 3);
      expect(stageFor(await store.get(study.id, principal.ownerId))).toMatchObject({
        kind: 'produce',
        writes: 'code',
        compileBeforeReview: true,
      });
      const code = 'def greet(name):\n    return f"Hello, {name}!"\n';
      const opened = await enterStep(study.id, [
        readResponse('src/greeting.py'),
        toolResponse([await writeCall(study.id, 'src/greeting.py', code)]),
        textResponse('The function is written. Build it when you are ready.'),
      ]);
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      const view = await learningView(principal, study.id);
      expect(view.actions).toEqual(expect.arrayContaining(['next', 'compile']));
      const before = await store.get(study.id, principal.ownerId);
      await expect(study.send('next')).rejects.toMatchObject({
        status: 409,
        reason: 'PBL_EXIT_BUILD_REQUIRED',
      });
      expect((await store.get(study.id, principal.ownerId)).state).toEqual(before.state);

      const build = (await study.send('compile')) as { id: string };
      // A build in flight owns the workspace; the exit returns once its result is collected.
      expect((await learningView(principal, study.id)).actions).not.toContain('next');
      await expect(study.send('next')).rejects.toThrow('Collect the pending test result');
      expect(await study.send('collect')).toMatchObject({ kind: 'compile', passed: true });
      expect(
        (
          await pool.query('SELECT result FROM pbl_v3_commands WHERE study_id=$1 AND id=$2', [
            study.id,
            `build:${build.id}`,
          ])
        ).rows[0].result,
      ).toMatchObject({
        kind: 'compile',
        passed: true,
        stageKey: 'greeting:3',
        fingerprint: filesFingerprint({ 'PLAN.md': GREETING_PLAN, 'src/greeting.py': code }),
      });
      await study.send('next');
      const row = await store.get(study.id, principal.ownerId);
      expect(row.state.position.stageIndex).toBe(4);
      expect(row.state.collected.greeting).toMatchObject({
        code: { kind: 'code', revision: 0 },
        codeReviewCompleted: true,
      });
    });
    // A rewrite of identical content saves nothing, so it is not this step's work: both host
    // checks on an opening turn read the same fact.
    it('asks once more for the work when the tutor rewrote identical content, and never reports an unopened step as done', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 3);
      const starter = project.files['greeting.py']!;
      const opened = await enterStep(study.id, [
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', starter)]),
        textResponse('The code is in greeting.py.'),
        textResponse('Now it is written.'),
      ]);
      // The host asked again, and the model still saved nothing. The learner has a reply but
      // no exit, so the turn is not reported as finished and can be retried.
      expect(opened.requests).toHaveLength(4);
      expect(opened.unused).toBe(0);
      // The write changed nothing, so no request of this turn may name the exit.
      for (const request of opened.requests)
        expect(requestExit(request)).not.toHaveProperty('appearsWithThisReply');
      expect(requestHostState(opened.requests[2]!)).not.toContain('Runtime continuation');
      expect(requestHostState(opened.requests[3]!)).toContain(
        'Runtime continuation: your reply already contains an explanation, but the source code has not been written in this step yet.',
      );
      expect(opened.session.status).toBe('failed');
      expect(opened.session.error).toContain('without recording its progress');
      // A write that saves nothing leaves no record either.
      expect(
        (await evidenceOf(study.id, 'file-edit')).filter((entry) => entry.stage_index === 3),
      ).toEqual([]);
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2]);
      const view = await learningView(principal, study.id);
      expect(view.roleRun).toMatchObject({
        status: 'failed',
        failure: 'unavailable',
        canRetry: true,
      });
      expect(view.actions).not.toContain('next');
    });
    it('opens a coding step once the tutor, asked again, saves real work', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 3);
      const starter = project.files['greeting.py']!;
      const opened = await enterStep(study.id, [
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', starter)]),
        textResponse('The code is in greeting.py.'),
        toolResponse([await writeCall(study.id, 'greeting.py', GREETING_CODE)]),
        textResponse('Now it is written.'),
      ]);
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      expect(opened.requests).toHaveLength(5);
      expect((await collectedFor(study.id)).openedStages).toContain(3);
      expect((await learningView(principal, study.id)).actions).toContain('next');
    });
    /** The facts about the step's exit button that one request's tail gave the model. */
    function requestExit(messages: readonly ModelMessage[]) {
      const exit = [...requestHostState(messages).matchAll(/"exit":(\{[^{}]*\})/g)].at(-1);
      if (!exit) throw new Error('Missing exit facts in the request tail');
      return JSON.parse(exit[1]!) as Record<string, unknown>;
    }
    it('opens a planning step on retry from the plan the learner saved, without asking the model again', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 2);
      const talk = ['Let us think about the plan together.', 'Tell me how you would build it.'];
      const opened = await enterStep(study.id, talk.map(textResponse));
      expect(opened.requests).toHaveLength(2);
      expect(opened.session.status).toBe('failed');
      expect(opened.session.error).toContain('without recording its progress');
      expect((await collectedFor(study.id)).openedStages).toEqual([0]);
      const inputs = await agents.listUserMessages(opened.sessionId);

      const own = 'My plan: build the text with an f-string and return it.';
      await study.send('save', { path: 'PLAN.md', text: own, expectedHash: digest('') });
      expect((await learningView(principal, study.id)).actions).not.toContain('next');
      expect(await study.send('retry')).toEqual({ sessionId: opened.sessionId });
      const retried = await runTurn(opened.sessionId, [
        textResponse('A reply the runner must not ask for.'),
      ]);
      // The replies already reached the learner and the step's file is saved now: the host
      // records the opening from its own facts and spends no model request on it.
      expect(retried.requests).toHaveLength(0);
      expect(retried.unused).toBe(1);
      expect(retried.session.status, retried.session.error).toBe('succeeded');
      expect((await storedReplies(opened.sessionId)).filter(Boolean)).toEqual(talk);
      expect(await agents.listUserMessages(opened.sessionId)).toEqual(inputs);
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2]);
      expect(
        (await orchestrationEvents(study.id)).filter((event) => event.type === 'stage.opened'),
      ).toEqual([
        { type: 'stage.opened', milestoneId: 'greeting', stageIndex: 0 },
        { type: 'stage.opened', milestoneId: 'greeting', stageIndex: 2 },
      ]);
      // The plan is the learner's: no role wrote over it.
      const environmentId = (await store.get(study.id, principal.ownerId)).environment_id!;
      expect(
        await (await SandboxService.forOwner(principal)).readText(environmentId, 'PLAN.md'),
      ).toBe(own);
      expect(await evidenceOf(study.id, 'file-edit')).toMatchObject([
        { actor: 'learner', stage_index: 2, detail: { path: 'PLAN.md', text: own } },
      ]);
      const view = await learningView(principal, study.id);
      expect(view.actions).toContain('next');
      expect(view.needsOpening).toBe(false);
      expect(view.roleRun).toMatchObject({ status: 'succeeded', canRetry: false });

      await study.send('next');
      const row = await store.get(study.id, principal.ownerId);
      expect(row.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex: 3 });
      expect(row.state.collected.greeting).toMatchObject({
        plan: { kind: 'plan', contentHash: digest(own), contentLength: own.length },
        planReviewCompleted: true,
      });
      expect(
        (await orchestrationEvents(study.id)).find((event) => event.type === 'artifact.recorded'),
      ).toMatchObject({ content: own });
    });
    it('opens a coding step on retry from the code the learner saved, without asking the model again', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 3);
      const starter = project.files['greeting.py']!;
      const talk = ['Let us read the plan before any code.', 'Which line would you write first?'];
      const opened = await enterStep(study.id, [
        ...talk.map(textResponse),
        textResponse('A third pass the runner must not ask for.'),
      ]);
      expect(opened.requests).toHaveLength(2);
      expect(opened.unused).toBe(1);
      expect(requestExit(opened.requests[0]!)).not.toHaveProperty('appearsWithThisReply');
      expect(requestHostState(opened.requests[1]!)).toContain(
        'Runtime continuation: your reply already contains an explanation, but the source code has not been written in this step yet.',
      );
      expect(opened.session.status).toBe('failed');
      expect(opened.session.error).toContain('without recording its progress');
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2]);
      expect((await learningView(principal, study.id)).roleRun).toMatchObject({
        status: 'failed',
        canRetry: true,
      });
      const inputs = await agents.listUserMessages(opened.sessionId);

      // The learner writes the function in the editor. Nothing in the plan file changes.
      await study.send('save', {
        path: 'greeting.py',
        text: GREETING_CODE,
        expectedHash: digest(starter),
      });
      expect((await learningView(principal, study.id)).actions).not.toContain('next');
      expect(await study.send('retry')).toEqual({ sessionId: opened.sessionId });
      const retried = await runTurn(opened.sessionId, [
        textResponse('A reply the runner must not ask for.'),
      ]);
      // The host reads every project file: together they are no longer the files the plan was
      // accepted on, so the replies already shown open the step with no model request.
      expect(retried.requests).toHaveLength(0);
      expect(retried.unused).toBe(1);
      expect(retried.session.status, retried.session.error).toBe('succeeded');
      expect((await storedReplies(opened.sessionId)).filter(Boolean)).toEqual(talk);
      expect(await agents.listUserMessages(opened.sessionId)).toEqual(inputs);
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2, 3]);
      // No role wrote the code: the only change recorded for this step is the learner's.
      expect(
        (await evidenceOf(study.id, 'file-edit')).filter((entry) => entry.stage_index === 3),
      ).toMatchObject([{ actor: 'learner', detail: { path: 'greeting.py', text: GREETING_CODE } }]);
      const view = await learningView(principal, study.id);
      expect(view.actions).toContain('next');
      expect(view.needsOpening).toBe(false);
      expect(view.roleRun).toMatchObject({ status: 'succeeded', canRetry: false });

      await study.send('next');
      const row = await store.get(study.id, principal.ownerId);
      expect(row.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex: 4 });
      expect(row.state.collected.greeting).toMatchObject({
        code: {
          kind: 'code',
          workspaceRevisionId: filesFingerprint({
            'PLAN.md': GREETING_PLAN,
            'greeting.py': GREETING_CODE,
          }),
        },
        codeReviewCompleted: true,
      });
    });
    it('opens a planning step from the saved plan on retry even when the record of its write is gone', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 2);
      const commit = LearningStore.prototype.commit;
      const failing = vi
        .spyOn(LearningStore.prototype, 'commit')
        .mockImplementation(async function (this: LearningStore, db, row, transition) {
          if (transition.events.some((event) => event.type === 'stage.opened'))
            throw new Error('progress write failed');
          return commit.call(this, db, row, transition);
        });
      onTestFinished(() => failing.mockRestore());
      const plan = 'Return the greeting with an f-string, then compare the returned text.';
      const closing = 'The plan is in PLAN.md. Read it and change anything you like.';
      const first = await enterStep(study.id, [
        readResponse('PLAN.md'),
        toolResponse([await writeCall(study.id, 'PLAN.md', plan)]),
        textResponse(closing),
        textResponse('A third pass the runner must not ask for.'),
      ]);
      // The tutor wrote and replied; only the host's own record of the opening failed to save.
      expect(first.requests).toHaveLength(3);
      expect(first.unused).toBe(1);
      expect(requestExit(first.requests[2]!)).toMatchObject({ appearsWithThisReply: true });
      expect(first.session.status).toBe('failed');
      expect(first.session.error).toContain('without recording its progress');
      expect((await collectedFor(study.id)).openedStages).toEqual([0]);
      expect((await learningView(principal, study.id)).actions).not.toContain('next');
      const environmentId = (await store.get(study.id, principal.ownerId)).environment_id!;
      const service = await SandboxService.forOwner(principal);
      expect(await service.readText(environmentId, 'PLAN.md')).toBe(plan);
      expect(await evidenceOf(study.id, 'file-edit')).toMatchObject([
        { actor: 'planner', stage_index: 2, detail: { path: 'PLAN.md', text: plan } },
      ]);

      // The record of who saved the file is lost. The file itself is still there.
      expect(
        (
          await pool.query("DELETE FROM pbl_v3_evidence WHERE study_id=$1 AND kind='file-edit'", [
            study.id,
          ])
        ).rowCount,
      ).toBe(1);
      failing.mockRestore();
      expect(await study.send('retry')).toEqual({ sessionId: first.sessionId });
      const retried = await runTurn(first.sessionId, [
        textResponse('A reply the runner must not ask for.'),
      ]);
      expect(retried.requests).toHaveLength(0);
      expect(retried.unused).toBe(1);
      expect(retried.session.status, retried.session.error).toBe('succeeded');
      expect((await storedReplies(first.sessionId)).filter(Boolean)).toEqual([closing]);
      expect(await service.readText(environmentId, 'PLAN.md')).toBe(plan);
      expect(await evidenceOf(study.id, 'file-edit')).toEqual([]);
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2]);
      const view = await learningView(principal, study.id);
      expect(view.actions).toContain('next');
      expect(view.roleRun).toMatchObject({ status: 'succeeded', canRetry: false });
      await study.send('next');
      expect((await collectedFor(study.id)).plan).toMatchObject({
        contentHash: digest(plan),
        contentLength: plan.length,
      });
    });
    it('does not open a planning step on a record of a plan write while PLAN.md is still what the step started from', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 2);
      const environmentId = (await store.get(study.id, principal.ownerId)).environment_id!;
      const service = await SandboxService.forOwner(principal);
      expect(await service.readText(environmentId, 'PLAN.md')).toBe(project.files['PLAN.md']);
      // A record says the planner wrote this step's plan. The file says nobody did.
      await pool.query(
        `INSERT INTO pbl_v3_evidence(study_id,milestone_id,stage_index,kind,actor,detail)
         VALUES($1,'greeting',2,'file-edit','planner',$2)`,
        [
          study.id,
          JSON.stringify({ path: 'PLAN.md', text: GREETING_PLAN, previousHash: digest('') }),
        ],
      );
      expect(await evidenceOf(study.id, 'file-edit')).toMatchObject([
        { actor: 'planner', milestone_id: 'greeting', stage_index: 2, detail: { path: 'PLAN.md' } },
      ]);

      const opened = await enterStep(study.id, [
        textResponse('The plan is ready in PLAN.md.'),
        textResponse('Open PLAN.md and read it.'),
        textResponse('A third pass the runner must not ask for.'),
      ]);
      const exit = requestExit(opened.requests[0]!);
      expect(exit).toMatchObject({
        showing: false,
        waitingFor:
          'It appears once the plan for this step has been saved and your reply has reached the learner.',
      });
      expect(exit).not.toHaveProperty('appearsWithThisReply');
      expect(opened.requests).toHaveLength(2);
      expect(opened.unused).toBe(1);
      expect(requestHostState(opened.requests[1]!)).toContain(
        'Runtime continuation: your reply already contains an explanation, but PLAN.md has not been written in this step yet.',
      );
      expect(requestExit(opened.requests[1]!)).not.toHaveProperty('appearsWithThisReply');
      expect(opened.session.status).toBe('failed');
      expect(opened.session.error).toContain('without recording its progress');
      expect((await collectedFor(study.id)).openedStages).toEqual([0]);
      const view = await learningView(principal, study.id);
      expect(view.roleRun).toMatchObject({
        status: 'failed',
        failure: 'unavailable',
        canRetry: true,
      });
      expect(view.actions).not.toContain('next');
      await expect(study.send('next')).rejects.toThrow('not available');
      expect(await service.readText(environmentId, 'PLAN.md')).toBe(project.files['PLAN.md']);
    });
    it('does not take the earlier milestone’s plan, still in PLAN.md, for the plan of a later milestone', async () => {
      const lab = installedProject({ id: 'greeting-python-lab', version: '1.1.0' });
      const study = await freshStudy(lab);
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const position = async () => (await store.get(study.id, principal.ownerId)).state.position;
      // The first milestone is passed whole; the second is walked up to its plan step.
      for (;;) {
        const { milestoneIndex, stageIndex } = await position();
        if (milestoneIndex === 1 && stageIndex === 2) break;
        await passStep(
          study.id,
          stageIndex === 3 ? { path: 'src/greeting.py', text: GREETING_CODE } : undefined,
        );
      }
      const row = await store.get(study.id, principal.ownerId);
      expect(stageFor(row)).toMatchObject({ kind: 'produce', writes: 'plan' });
      expect(row.state.collected.greeting!.plan).toMatchObject({
        contentHash: digest(GREETING_PLAN),
      });
      const service = await SandboxService.forOwner(principal);
      // PLAN.md is not empty here: it still holds the plan accepted for the first milestone.
      expect(await service.readText(row.environment_id!, 'PLAN.md')).toBe(GREETING_PLAN);

      const talk = ['The next part trims the name.', 'How would you describe that in the plan?'];
      const opened = await enterStep(study.id, [
        ...talk.map(textResponse),
        textResponse('A third pass the runner must not ask for.'),
      ]);
      expect(requestExit(opened.requests[0]!)).not.toHaveProperty('appearsWithThisReply');
      expect(opened.requests).toHaveLength(2);
      expect(opened.unused).toBe(1);
      expect(requestHostState(opened.requests[1]!)).toContain(
        'Runtime continuation: your reply already contains an explanation, but PLAN.md has not been written in this step yet.',
      );
      expect(opened.session.status).toBe('failed');
      expect(opened.session.error).toContain('without recording its progress');
      expect((await collectedFor(study.id)).openedStages).toEqual([0]);
      expect((await learningView(principal, study.id)).actions).not.toContain('next');

      // The learner appends this milestone's section; the retry opens the step from the file.
      const appended = GREETING_PLAN + '\n## Milestone 2\nTrim the name before greeting.\n';
      await study.send('save', {
        path: 'PLAN.md',
        text: appended,
        expectedHash: digest(GREETING_PLAN),
      });
      expect(await study.send('retry')).toEqual({ sessionId: opened.sessionId });
      const retried = await runTurn(opened.sessionId, [
        textResponse('A reply the runner must not ask for.'),
      ]);
      expect(retried.requests).toHaveLength(0);
      expect(retried.unused).toBe(1);
      expect(retried.session.status, retried.session.error).toBe('succeeded');
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2]);
      expect((await learningView(principal, study.id)).actions).toContain('next');
      await study.send('next');
      expect(
        (await store.get(study.id, principal.ownerId)).state.collected.normalize,
      ).toMatchObject({
        plan: { milestoneId: 'normalize', contentHash: digest(appended) },
        planReviewCompleted: true,
      });
    });
    it.each([
      ['plan', 2, 'PLAN.md', GREETING_PLAN],
      ['code', 3, 'greeting.py', GREETING_CODE],
    ] as const)(
      'tells the tutor the exit appears with its reply only once the %s is saved',
      async (writes, stageIndex, path, text) => {
        const study = await freshStudy();
        onTestFinished(() => releasePreparationFixtures([study.id]));
        await advanceTo(study.id, stageIndex);
        const opened = await enterStep(study.id, [
          readResponse(path),
          toolResponse([await writeCall(study.id, path, text)]),
          textResponse(`${path} is written. Have a look.`),
        ]);
        expect(opened.session.status, opened.session.error).toBe('succeeded');
        expect(opened.requests).toHaveLength(3);
        // Nothing is saved yet: a reply alone opens nothing, so it must not name the button.
        const before = requestExit(opened.requests[0]!);
        expect(before).toMatchObject({
          showing: false,
          waitingFor: `It appears once the ${writes} for this step has been saved and your reply has reached the learner.`,
        });
        expect(before).not.toHaveProperty('appearsWithThisReply');
        expect(before).not.toHaveProperty('effect');
        // The write of this same turn is read before the next request.
        expect(requestExit(opened.requests[2]!)).toMatchObject({
          showing: false,
          appearsWithThisReply: true,
          waitingFor: `The ${writes} for this step is saved. It appears as soon as your reply has reached the learner.`,
        });
        expect((await collectedFor(study.id)).openedStages).toContain(stageIndex);

        // Once the step is open the button is showing, and nothing is left to wait for.
        const followUp = await chatTurn(study.id, 'What should I look at first?', [
          textResponse('Start with the first line.'),
        ]);
        expect(followUp.session.status, followUp.session.error).toBe('succeeded');
        const showing = requestExit(followUp.requests[0]!);
        expect(showing).toMatchObject({
          showing: true,
          effect: `Accepts the saved ${writes} exactly as it is now, then enters the next step.`,
        });
        expect(showing).not.toHaveProperty('appearsWithThisReply');
        expect(showing).not.toHaveProperty('waitingFor');
      },
    );
    /**
     * A learner at the test step changes one file in the terminal; the workspace is backed up and
     * its environment is then lost. The restored file is not the accepted one, so progress lands
     * back on the step that produces it.
     */
    async function restoredFromTestStep(path: 'PLAN.md' | 'greeting.py', edited: string) {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 4);
      const before = await store.get(study.id, principal.ownerId);
      expect(before.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex: 4 });
      expect(before.state.collected.greeting).toMatchObject({
        plan: { contentHash: digest(GREETING_PLAN) },
        code: {
          workspaceRevisionId: filesFingerprint({
            'PLAN.md': GREETING_PLAN,
            'greeting.py': GREETING_CODE,
          }),
        },
        openedStages: [0, 2, 3],
      });
      const bindings = await store.roles(study.id);
      const planner = bindings.find((binding) => binding.role === 'planner')!;
      const coder = bindings.find((binding) => binding.role === 'coder')!;
      expect(planner.stage_key).toBe('greeting:2');
      expect(coder.stage_key).toBe('greeting:3');
      await writeFile(join(mocked.root, before.environment_id!, path), edited);
      await study.send('checkpoint');
      mocked.missing.add(before.environment_id!);
      await study.send('prepare');
      const restored = await store.get(study.id, principal.ownerId);
      expect(restored.environment_id).not.toBe(before.environment_id);
      expect(
        await (await SandboxService.forOwner(principal)).readText(restored.environment_id!, path),
      ).toBe(edited);
      return { study, before, restored, planner, coder };
    }
    it('enters the plan step and the steps after it again when a restore moves progress back', async () => {
      const { study, restored, planner } = await restoredFromTestStep(
        'PLAN.md',
        'Print the greeting instead of returning it.',
      );
      expect(restored.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex: 2 });
      expect(restored.state.milestones[0]!.completedStageIndexes).toEqual([0, 1]);
      // The plan and code steps are no longer opened; the teaching step before them still is.
      expect(restored.state.collected.greeting).toMatchObject({
        plan: null,
        planReviewCompleted: false,
        code: null,
        codeReviewCompleted: false,
        openedStages: [0],
      });
      expect(restored.environment_recovery).toMatchObject({ progressReset: true });
      expect(Date.parse(restored.environment_recovery!.progressResetAt!)).not.toBeNaN();
      // No role still counts as woken for a step.
      const roles = await store.roles(study.id);
      expect(roles.map((binding) => binding.role).sort()).toEqual([
        'coder',
        'discussion',
        'planner',
      ]);
      expect(roles.map((binding) => binding.stage_key)).toEqual(['', '', '']);
      const view = await learningView(principal, study.id);
      expect(view.stage).toMatchObject({ kind: 'produce', writes: 'plan' });
      expect(view.needsOpening).toBe(true);
      expect(view.actions).not.toContain('next');
      expect(view.recovery).toMatchObject({ progressReset: true });
      await expect(study.send('next')).rejects.toThrow('not available');

      // Entering the step wakes its tutor again: a new opening turn in the planner's session.
      expect(await study.send('begin')).toEqual({ sessionId: planner.session_id });
      const plan = 'Return the greeting built with an f-string.';
      const opened = await runTurn(planner.session_id, [
        readResponse('PLAN.md'),
        toolResponse([await writeCall(study.id, 'PLAN.md', plan)]),
        textResponse('I rewrote the plan in PLAN.md. Have a look.'),
      ]);
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      expect(opened.requests).toHaveLength(3);
      expect(opened.unused).toBe(0);
      expect(requestHostState(opened.requests[0]!)).toContain('"startedBy":"host_step_entry"');
      const inputs = (await agents.readEventsAfter(planner.session_id, 0, 1000)).filter(
        (event) => event.type === 'user_message',
      );
      expect(inputs.map((event) => event.data)).toMatchObject([
        { pblOpening: true },
        { pblOpening: true },
      ]);
      expect(await recordedEdits(study.id, 2)).toEqual([
        { actor: 'planner', path: 'PLAN.md', text: GREETING_PLAN },
        { actor: 'planner', path: 'PLAN.md', text: plan },
      ]);
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2]);
      expect(
        (await orchestrationEvents(study.id))
          .filter((event) => event.type === 'stage.opened')
          .map((event) => event.stageIndex),
      ).toEqual([0, 2, 3, 2]);
      expect((await learningView(principal, study.id)).actions).toContain('next');

      // The code step after it is entered again as well, although its tutor opened it before.
      await study.send('next');
      expect((await collectedFor(study.id)).plan).toMatchObject({ contentHash: digest(plan) });
      const coding = await learningView(principal, study.id);
      expect(coding.stage).toMatchObject({ kind: 'produce', writes: 'code' });
      expect(coding.needsOpening).toBe(true);
      expect(studySnapshot(coding).view.actions).toContain('begin');
      expect(coding.actions).not.toContain('next');
      expect(
        (await store.roles(study.id)).find((binding) => binding.role === 'coder')?.stage_key,
      ).toBe('');
    });
    // After a restore the restored files decide whether the re-entered step's work exists.
    it.each([
      ['plan', 2, 'PLAN.md', 'Print the greeting instead of returning it.'],
      ['code', 3, 'greeting.py', 'def greet(name):\n    return "Hello, " + name + "!"\n'],
    ] as const)(
      'opens a re-entered %s step on a reply alone when the restored files already hold its work',
      async (writes, stageIndex, path, edited) => {
        const { study, restored, planner, coder } = await restoredFromTestStep(path, edited);
        const earlier = writes === 'plan' ? [0] : [0, 2];
        expect(restored.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex });
        expect(restored.state.collected.greeting!.openedStages).toEqual(earlier);
        expect(restored.state.collected.greeting![writes]).toBeNull();
        const entered = await learningView(principal, study.id);
        expect(entered.stage).toMatchObject({ kind: 'produce', writes });
        expect(entered.needsOpening).toBe(true);
        expect(entered.actions).not.toContain('next');
        const recorded = await evidenceOf(study.id, 'file-edit');

        const reply = 'Your own version is what we continue from. Read it once more.';
        const opened = await enterStep(study.id, [
          textResponse(reply),
          textResponse('A second pass the runner must not ask for.'),
        ]);
        expect(opened.sessionId).toBe((writes === 'plan' ? planner : coder).session_id);
        expect(requestHostState(opened.requests[0]!)).toContain('"startedBy":"host_step_entry"');
        // The restored file is read before the first request: the tutor is told the work is saved.
        expect(requestExit(opened.requests[0]!)).toMatchObject({
          showing: false,
          appearsWithThisReply: true,
          waitingFor: `The ${writes} for this step is saved. It appears as soon as your reply has reached the learner.`,
        });
        // A reply is all the opening owes: nobody is asked to write the file again.
        expect(opened.session.status, opened.session.error).toBe('succeeded');
        expect(opened.requests).toHaveLength(1);
        expect(opened.unused).toBe(1);
        expect((await storedReplies(opened.sessionId)).at(-1)).toBe(reply);
        expect(await evidenceOf(study.id, 'file-edit')).toEqual(recorded);
        expect(
          await (await SandboxService.forOwner(principal)).readText(restored.environment_id!, path),
        ).toBe(edited);
        expect((await collectedFor(study.id)).openedStages).toEqual([...earlier, stageIndex]);
        const view = await learningView(principal, study.id);
        expect(view.actions).toContain('next');
        expect(view.needsOpening).toBe(false);
        expect(view.roleRun).toMatchObject({ status: 'succeeded', canRetry: false });

        // The exit accepts the restored text as this step's work.
        await study.send('next');
        const row = await store.get(study.id, principal.ownerId);
        expect(row.state.position).toMatchObject({
          milestoneId: 'greeting',
          stageIndex: stageIndex + 1,
        });
        const accepted = (await orchestrationEvents(study.id))
          .filter((event) => event.type === 'artifact.recorded')
          .at(-1);
        if (writes === 'plan') {
          expect(row.state.collected.greeting).toMatchObject({
            plan: { kind: 'plan', contentHash: digest(edited), contentLength: edited.length },
            planReviewCompleted: true,
          });
          expect(accepted).toMatchObject({ content: edited });
        } else {
          expect(row.state.collected.greeting).toMatchObject({
            plan: { contentHash: digest(GREETING_PLAN) },
            code: {
              kind: 'code',
              workspaceRevisionId: filesFingerprint({
                'PLAN.md': GREETING_PLAN,
                'greeting.py': edited,
              }),
            },
            codeReviewCompleted: true,
          });
          expect(accepted).toMatchObject({ changedPaths: ['greeting.py'] });
        }
      },
    );
    it.each([
      ['plan', 2, 'PLAN.md', 'planner', 'PLAN.md'],
      ['code', 3, 'greeting.py', 'coder', 'the source code'],
    ] as const)(
      'still owes the %s of a re-entered step whose restored files are what the step starts from, whatever was recorded before',
      async (writes, stageIndex, path, role, owed) => {
        // What the step starts from: an empty PLAN.md, or the code as it stood at the accepted plan.
        const baseline = project.files[path]!;
        const firstPass = writes === 'plan' ? GREETING_PLAN : GREETING_CODE;
        const { study, restored, planner, coder } = await restoredFromTestStep(path, baseline);
        const tutor = writes === 'plan' ? planner : coder;
        const earlier = writes === 'plan' ? [0] : [0, 2];
        expect(restored.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex });
        expect(restored.state.collected.greeting!.openedStages).toEqual(earlier);
        // The first pass is still on record under this very step. It no longer decides anything.
        expect(await recordedEdits(study.id, stageIndex)).toEqual([
          { actor: role, path, text: firstPass },
        ]);

        const opened = await enterStep(study.id, [
          textResponse('That file changed. Let us look at it again.'),
          textResponse('Tell me what the function should hand back.'),
          textResponse('A third pass the runner must not ask for.'),
        ]);
        expect(opened.sessionId).toBe(tutor.session_id);
        const exit = requestExit(opened.requests[0]!);
        expect(exit).toMatchObject({
          showing: false,
          waitingFor: `It appears once the ${writes} for this step has been saved and your reply has reached the learner.`,
        });
        expect(exit).not.toHaveProperty('appearsWithThisReply');
        expect(opened.requests).toHaveLength(2);
        expect(opened.unused).toBe(1);
        expect(requestHostState(opened.requests[1]!)).toContain(
          `Runtime continuation: your reply already contains an explanation, but ${owed} has not been written in this step yet.`,
        );
        expect(requestExit(opened.requests[1]!)).not.toHaveProperty('appearsWithThisReply');
        expect(opened.session.status).toBe('failed');
        expect(opened.session.error).toContain('without recording its progress');
        expect((await collectedFor(study.id)).openedStages).toEqual(earlier);
        const failed = await learningView(principal, study.id);
        expect(failed.roleRun).toMatchObject({
          status: 'failed',
          failure: 'unavailable',
          canRetry: true,
        });
        expect(failed.actions).not.toContain('next');
        await expect(study.send('next')).rejects.toThrow('not available');

        // Retrying finds the same files, asks once more, and this time the tutor writes.
        expect(await study.send('retry')).toEqual({ sessionId: tutor.session_id });
        const rewritten =
          writes === 'plan'
            ? 'Return the greeting built with an f-string.'
            : 'def greet(name):\n    return "Hello, " + name + "!"\n';
        const retried = await runTurn(tutor.session_id, [
          readResponse(path),
          toolResponse([await writeCall(study.id, path, rewritten)]),
          textResponse(`${path} is written again. Have a look.`),
        ]);
        expect(retried.session.status, retried.session.error).toBe('succeeded');
        expect(retried.requests).toHaveLength(3);
        expect(retried.unused).toBe(0);
        expect(requestExit(retried.requests[0]!)).not.toHaveProperty('appearsWithThisReply');
        expect(requestExit(retried.requests[2]!)).toMatchObject({ appearsWithThisReply: true });
        expect(await recordedEdits(study.id, stageIndex)).toEqual([
          { actor: role, path, text: firstPass },
          { actor: role, path, text: rewritten },
        ]);
        expect((await collectedFor(study.id)).openedStages).toEqual([...earlier, stageIndex]);
        const view = await learningView(principal, study.id);
        expect(view.actions).toContain('next');
        expect(view.roleRun).toMatchObject({ status: 'succeeded', canRetry: false });
      },
    );
    /**
     * A learner stands at a plan or code step its tutor has opened, and does not leave it. The
     * environment is then lost and the workspace comes back from the last backup: one taken
     * after the tutor's write, or the one that was there before it.
     */
    async function restoredAtOpenedStep(writes: 'plan' | 'code', backedUp: boolean) {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const stageIndex = writes === 'plan' ? 2 : 3;
      const path = writes === 'plan' ? 'PLAN.md' : 'greeting.py';
      const work = writes === 'plan' ? GREETING_PLAN : GREETING_CODE;
      const earlier = writes === 'plan' ? [0] : [0, 2];
      await advanceTo(study.id, stageIndex);
      const first = await enterStep(study.id, [
        readResponse(path),
        toolResponse([await writeCall(study.id, path, work)]),
        textResponse(`${path} is written. Have a look.`),
      ]);
      expect(first.session.status, first.session.error).toBe('succeeded');
      const before = await store.get(study.id, principal.ownerId);
      expect(before.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex });
      expect(before.state.collected.greeting!.openedStages).toEqual([...earlier, stageIndex]);
      expect((await learningView(principal, study.id)).actions).toContain('next');
      const tutor = (await store.roles(study.id)).find(
        (binding) => binding.role === (writes === 'plan' ? 'planner' : 'coder'),
      )!;
      expect(tutor).toMatchObject({
        session_id: first.sessionId,
        stage_key: `greeting:${stageIndex}`,
      });
      const service = await SandboxService.forOwner(principal);
      // The last backup before the write: none in the plan step, the accepted plan in the code step.
      const saved = (await service.checkpoint(before.environment_id!))?.revision ?? 0;
      expect(saved).toBe(writes === 'plan' ? 0 : 1);
      if (backedUp) await study.send('checkpoint');
      mocked.missing.add(before.environment_id!);
      await study.send('prepare');
      const restored = await store.get(study.id, principal.ownerId);
      expect(restored.environment_id).not.toBe(before.environment_id);
      expect(await service.readText(restored.environment_id!, path)).toBe(
        backedUp ? work : project.files[path],
      );
      expect(restored.environment_recovery).toMatchObject({
        checkpointRevision: backedUp ? saved + 1 : saved,
      });
      return { study, before, restored, tutor, stageIndex, path, work, earlier };
    }
    /** The opening turns the host has started in one role session. */
    const openingInputs = async (sessionId: string) =>
      (await agents.readEventsAfter(sessionId, 0, 1000))
        .filter((event) => event.type === 'user_message')
        .map((event) => event.data);
    const openedEvents = async (id: string, stageIndex: number) =>
      (await orchestrationEvents(id)).filter(
        (event) => event.type === 'stage.opened' && event.stageIndex === stageIndex,
      );
    it.each([
      ['plan', 'planner', 'PLAN.md', 'Return the greeting built with an f-string.'],
      ['code', 'coder', 'the source code', 'def greet(name):\n    return "Hello, " + name + "!"\n'],
    ] as const)(
      'opens an opened %s step again where the learner stands when the restored files no longer hold its work',
      async (writes, role, owed, rewritten) => {
        const { study, before, restored, tutor, stageIndex, path, work, earlier } =
          await restoredAtOpenedStep(writes, false);
        // The learner stands where they stood. Only the opening of this step is gone.
        expect(restored.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex });
        expect(restored.state.milestones[0]!.completedStageIndexes).toEqual(
          before.state.milestones[0]!.completedStageIndexes,
        );
        expect(restored.state.collected.greeting!.openedStages).toEqual(earlier);
        expect(restored.state.collected.greeting!.plan).toEqual(
          before.state.collected.greeting!.plan,
        );
        // No progress moved back, so none is reported as reset.
        expect(restored.environment_recovery).toMatchObject({ progressReset: false });
        // No role still counts as woken for a step, this step's tutor included.
        const roles = await store.roles(study.id);
        expect(roles.map((binding) => binding.role)).toContain(role);
        expect(new Set(roles.map((binding) => binding.stage_key))).toEqual(new Set(['']));
        const entered = await learningView(principal, study.id);
        expect(entered.stage).toMatchObject({ kind: 'produce', writes });
        expect(entered.needsOpening).toBe(true);
        expect(entered.actions).not.toContain('next');
        expect(entered.recovery).toMatchObject({ progressReset: false });
        await expect(study.send('next')).rejects.toThrow('not available');

        // Entering the step wakes its tutor again, in the same session, as a new opening turn.
        expect(await study.send('begin')).toEqual({ sessionId: tutor.session_id });
        const promise = 'The workspace was restored. Let me put this step back.';
        const closing = `${path} is written again. Have a look.`;
        const opened = await runTurn(tutor.session_id, [
          textResponse(promise),
          readResponse(path),
          toolResponse([await writeCall(study.id, path, rewritten)]),
          textResponse(closing),
        ]);
        expect(opened.session.status, opened.session.error).toBe('succeeded');
        expect(opened.requests).toHaveLength(4);
        expect(opened.unused).toBe(0);
        expect(requestHostState(opened.requests[0]!)).toContain('"startedBy":"host_step_entry"');
        expect(await openingInputs(tutor.session_id)).toMatchObject([
          { pblOpening: true },
          { pblOpening: true },
        ]);
        // The first opening's write is still in this session's history. The files decide.
        const exit = requestExit(opened.requests[0]!);
        expect(exit).toMatchObject({
          showing: false,
          waitingFor: `It appears once the ${writes} for this step has been saved and your reply has reached the learner.`,
        });
        expect(exit).not.toHaveProperty('appearsWithThisReply');
        expect(requestHostState(opened.requests[0]!)).not.toContain('Runtime continuation');
        // A reply alone does not open it again: the tutor owes the work once more.
        expect(requestHostState(opened.requests[1]!)).toContain(
          `Runtime continuation: your reply already contains an explanation, but ${owed} has not been written in this step yet.`,
        );
        expect(requestExit(opened.requests[1]!)).not.toHaveProperty('appearsWithThisReply');
        expect(requestHostState(opened.requests[3]!)).not.toContain('Runtime continuation');
        expect(requestExit(opened.requests[3]!)).toMatchObject({
          showing: false,
          appearsWithThisReply: true,
          waitingFor: `The ${writes} for this step is saved. It appears as soon as your reply has reached the learner.`,
        });
        expect(await recordedEdits(study.id, stageIndex)).toEqual([
          { actor: role, path, text: work },
          { actor: role, path, text: rewritten },
        ]);
        expect((await collectedFor(study.id)).openedStages).toEqual([...earlier, stageIndex]);
        expect(await openedEvents(study.id, stageIndex)).toHaveLength(2);
        const view = await learningView(principal, study.id);
        expect(view.actions).toContain('next');
        expect(view.needsOpening).toBe(false);
        expect(view.roleRun).toMatchObject({ status: 'succeeded', canRetry: false });

        // The exit accepts what the tutor wrote the second time.
        await study.send('next');
        const row = await store.get(study.id, principal.ownerId);
        expect(row.state.position).toMatchObject({
          milestoneId: 'greeting',
          stageIndex: stageIndex + 1,
        });
        if (writes === 'plan')
          expect(row.state.collected.greeting).toMatchObject({
            plan: { kind: 'plan', contentHash: digest(rewritten) },
            planReviewCompleted: true,
          });
        else
          expect(row.state.collected.greeting).toMatchObject({
            plan: { contentHash: digest(GREETING_PLAN) },
            code: {
              kind: 'code',
              workspaceRevisionId: filesFingerprint({
                'PLAN.md': GREETING_PLAN,
                'greeting.py': rewritten,
              }),
            },
            codeReviewCompleted: true,
          });
      },
    );
    it.each(['plan', 'code'] as const)(
      'keeps an opened %s step open when the restored backup still holds its work',
      async (writes) => {
        const { study, before, restored, tutor, stageIndex, path, work, earlier } =
          await restoredAtOpenedStep(writes, true);
        expect(restored.state.position).toMatchObject({ milestoneId: 'greeting', stageIndex });
        expect(restored.state.collected.greeting).toEqual(before.state.collected.greeting);
        expect(restored.state.collected.greeting!.openedStages).toEqual([...earlier, stageIndex]);
        expect(restored.environment_recovery).toMatchObject({ progressReset: false });
        // The tutor still counts as having opened this step.
        expect(
          (await store.roles(study.id)).find((binding) => binding.role === tutor.role)?.stage_key,
        ).toBe(`greeting:${stageIndex}`);
        const view = await learningView(principal, study.id);
        expect(view.stage).toMatchObject({ kind: 'produce', writes });
        expect(view.needsOpening).toBe(false);
        expect(view.actions).toContain('next');

        // Entering the step again starts nothing: no turn is queued and no model is asked.
        const requests = mocked.modelRequests.length;
        expect(await study.send('begin')).toEqual({ alreadyStarted: true });
        expect((await agents.getSession(tutor.session_id))?.status).toBe('succeeded');
        expect(mocked.modelRequests).toHaveLength(requests);
        expect(await openingInputs(tutor.session_id)).toMatchObject([{ pblOpening: true }]);
        expect(await openedEvents(study.id, stageIndex)).toHaveLength(1);
        expect(await recordedEdits(study.id, stageIndex)).toEqual([
          { actor: tutor.role, path, text: work },
        ]);

        // The button that was offered before the loss is still accepted.
        await study.send('next');
        const row = await store.get(study.id, principal.ownerId);
        expect(row.state.position).toMatchObject({
          milestoneId: 'greeting',
          stageIndex: stageIndex + 1,
        });
        expect(row.state.collected.greeting![writes]).toMatchObject(
          writes === 'plan'
            ? { kind: 'plan', contentHash: digest(work) }
            : {
                kind: 'code',
                workspaceRevisionId: filesFingerprint({
                  'PLAN.md': GREETING_PLAN,
                  'greeting.py': work,
                }),
              },
        );
      },
    );
    /** A second write of one turn: the file tool is given the hash of what the first one saved. */
    const rewriteCall = (path: string, saved: string, text: string) => ({
      name: 'write_file',
      input: { path, text, expectedHash: digest(saved) },
    });
    it.each([
      ['the empty starter file of the first milestone', false],
      ['the plan accepted for the earlier milestone', true],
    ] as const)(
      'asks once more and fails a planning opening whose tutor wrote a plan and then put PLAN.md back to %s',
      async (_label, later) => {
        const definition = later
          ? installedProject({ id: 'greeting-python-lab', version: '1.1.0' })
          : project;
        const study = await freshStudy(definition);
        onTestFinished(() => releasePreparationFixtures([study.id]));
        const milestoneIndex = later ? 1 : 0;
        // Walk to the plan step: of the first milestone, or of the second after the whole first.
        for (;;) {
          const { position } = (await store.get(study.id, principal.ownerId)).state;
          if (position.milestoneIndex === milestoneIndex && position.stageIndex === 2) break;
          await passStep(
            study.id,
            later && position.stageIndex === 3
              ? { path: 'src/greeting.py', text: GREETING_CODE }
              : undefined,
          );
        }
        const row = await store.get(study.id, principal.ownerId);
        const milestoneId = row.state.position.milestoneId!;
        expect(stageFor(row)).toMatchObject({ kind: 'produce', writes: 'plan' });
        const service = await SandboxService.forOwner(principal);
        // What the step starts from: nothing, or the plan the earlier milestone was accepted with.
        const baseline = later ? GREETING_PLAN : '';
        expect(await service.readText(row.environment_id!, 'PLAN.md')).toBe(baseline);
        const plan = later
          ? GREETING_PLAN + '\n## Milestone 2\nTrim the name before greeting.\n'
          : 'Return the greeting with an f-string, then compare the returned text.';

        const opened = await enterStep(study.id, [
          readResponse('PLAN.md'),
          toolResponse([await writeCall(study.id, 'PLAN.md', plan)]),
          toolResponse([rewriteCall('PLAN.md', plan, baseline)]),
          textResponse('I drafted a plan and took it back. What would you put in it?'),
          textResponse('Tell me how you would build it.'),
          textResponse('A further pass the runner must not ask for.'),
        ]);
        // Both writes were accepted by the file tool and are on record, in order.
        expect(
          (await evidenceOf(study.id, 'file-edit'))
            .filter((entry) => entry.milestone_id === milestoneId && entry.stage_index === 2)
            .map((entry) => [entry.actor, entry.detail.path, entry.detail.text]),
        ).toEqual([
          ['planner', 'PLAN.md', plan],
          ['planner', 'PLAN.md', baseline],
        ]);
        expect(await service.readText(row.environment_id!, 'PLAN.md')).toBe(baseline);
        expect(opened.requests).toHaveLength(5);
        expect(opened.unused).toBe(1);
        const waiting =
          'It appears once the plan for this step has been saved and your reply has reached the learner.';
        expect(requestExit(opened.requests[0]!)).toMatchObject({ waitingFor: waiting });
        expect(requestExit(opened.requests[0]!)).not.toHaveProperty('appearsWithThisReply');
        // The fact rises with the first write and falls with the second.
        expect(requestExit(opened.requests[2]!)).toMatchObject({ appearsWithThisReply: true });
        expect(requestExit(opened.requests[3]!)).toMatchObject({ waitingFor: waiting });
        expect(requestExit(opened.requests[3]!)).not.toHaveProperty('appearsWithThisReply');
        for (const request of opened.requests.slice(0, 4))
          expect(requestHostState(request)).not.toContain('Runtime continuation');
        // The reply stands, but the plan is not there: the host asks for it once more.
        expect(requestHostState(opened.requests[4]!)).toContain(
          'Runtime continuation: your reply already contains an explanation, but PLAN.md has not been written in this step yet.',
        );
        expect(requestExit(opened.requests[4]!)).not.toHaveProperty('appearsWithThisReply');
        // Still nothing saved: the step has no exit, so the turn is not reported as done.
        expect(opened.session.status).toBe('failed');
        expect(opened.session.error).toContain('without recording its progress');
        expect((await collectedFor(study.id)).openedStages).toEqual([0]);
        expect(
          (await orchestrationEvents(study.id)).filter(
            (event) =>
              event.type === 'stage.opened' &&
              event.milestoneId === milestoneId &&
              event.stageIndex === 2,
          ),
        ).toEqual([]);
        const view = await learningView(principal, study.id);
        expect(view.roleRun).toMatchObject({
          status: 'failed',
          failure: 'unavailable',
          canRetry: true,
        });
        expect(view.actions).not.toContain('next');
        await expect(study.send('next')).rejects.toThrow('not available');
      },
    );
    it('blocks replacement from an excerpt or a sibling read, then saves a full edit once', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 3);
      const path = 'greeting.py';
      const truncated = await writeCall(study.id, path, '# heading\ndef greet(name):\n');
      const opened = await enterStep(study.id, [
        toolResponse([{ name: 'read_file', input: { path, endLine: 1 } }]),
        toolResponse([truncated]),
        toolResponse([{ name: 'read_file', input: { path } }, truncated]),
        toolResponse([await writeCall(study.id, path, GREETING_CODE)]),
        textResponse('I saved the complete greeting.'),
      ]);
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      expect(await recordedEdits(study.id, 3)).toEqual([
        { actor: 'coder', path, text: GREETING_CODE },
      ]);
    });
    it('records the entire saved source for an edit made from an excerpt', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 3);
      const path = 'greeting.py';
      const text = project.files[path]!;
      const oldText = text.slice(0, text.indexOf('\n') + 1);
      const newText = '# Greeting\n' + oldText;
      const { editHash } = writeBase(
        path,
        { text, hash: digest(text), range: { start: 0, end: oldText.length } },
        [],
      );
      const opened = await enterStep(study.id, [
        toolResponse([{ name: 'read_file', input: { path, endLine: 1 } }]),
        toolResponse([
          {
            name: 'write_file',
            input: { path, expectedHash: editHash, edit: { oldText, newText } },
          },
        ]),
        textResponse('I added a heading.'),
      ]);
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      expect(opened.unused).toBe(0);
      expect(await recordedEdits(study.id, 3)).toEqual([
        { actor: 'coder', path, text: '# Greeting\n' + text },
      ]);
      expect((await learningView(principal, study.id)).actions).toContain('next');
    });
    it('keeps asking for the code after a write that was undone, until the files hold it', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 3);
      const starter = project.files['greeting.py']!;
      const opened = await enterStep(study.id, [
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', GREETING_CODE)]),
        toolResponse([rewriteCall('greeting.py', GREETING_CODE, starter)]),
        textResponse('I put the starter back so that we can write it together.'),
        // The pass the host asks for.
        toolResponse([{ name: 'read_file', input: { path: 'greeting.py' } }]),
        toolResponse([rewriteCall('greeting.py', starter, GREETING_CODE)]),
        textResponse('The function is in greeting.py now.'),
      ]);
      expect(opened.requests).toHaveLength(7);
      expect(opened.unused).toBe(0);
      expect(requestExit(opened.requests[2]!)).toMatchObject({ appearsWithThisReply: true });
      expect(requestExit(opened.requests[3]!)).not.toHaveProperty('appearsWithThisReply');
      for (const request of opened.requests.slice(0, 4))
        expect(requestHostState(request)).not.toContain('Runtime continuation');
      // A write that changed the file is in the transcript. The files are the starter again,
      // so the instruction is sent, and sent again after a call that saved nothing.
      const owed =
        'Runtime continuation: your reply already contains an explanation, but the source code has not been written in this step yet.';
      for (const request of opened.requests.slice(4, 6)) {
        expect(requestHostState(request)).toContain(owed);
        expect(requestExit(request)).not.toHaveProperty('appearsWithThisReply');
      }
      // The write that puts the work back is what withdraws it.
      expect(requestHostState(opened.requests[6]!)).not.toContain('Runtime continuation');
      expect(requestExit(opened.requests[6]!)).toMatchObject({ appearsWithThisReply: true });
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      expect(await recordedEdits(study.id, 3)).toEqual([
        { actor: 'coder', path: 'greeting.py', text: GREETING_CODE },
        { actor: 'coder', path: 'greeting.py', text: starter },
        { actor: 'coder', path: 'greeting.py', text: GREETING_CODE },
      ]);
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2, 3]);
      const view = await learningView(principal, study.id);
      expect(view.actions).toContain('next');
      expect(view.roleRun).toMatchObject({ status: 'succeeded', canRetry: false });
    });
    it('walks all seven steps on host-recorded facts, offering no progress tool, and ends the project from the last recap', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const offered: Record<number, string[]> = {};
      const systems: Record<number, string> = {};
      const prompts: string[] = [];
      /** The learner enters a step and its role answers; every request it made is kept. */
      const open = async (responses: ModelFrames[]) => {
        const step = (await store.get(study.id, principal.ownerId)).state.position.stageIndex;
        const turn = await enterStep(study.id, responses);
        expect(turn.session.status, turn.session.error).toBe('succeeded');
        expect(turn.unused).toBe(0);
        offered[step] = turn.tools[0]!;
        systems[step] = turn.systems[0]!;
        // The entry reply of a talking step starts at once; producing an artifact gets thought.
        expect(turn.thinking[0]).toEqual(
          step === 2 || step === 3
            ? { mode: 'enabled', effort: 'low', level: 'low' }
            : { mode: 'disabled' },
        );
        for (const tools of turn.tools) expect(tools).toEqual(offered[step]);
        // Nothing in the system prompt changes while a step is in progress.
        for (const system of turn.systems) expect(system).toBe(systems[step]);
        prompts.push(...turn.systems.map((system) => system ?? ''));
        for (const request of turn.requests) prompts.push(requestHostState(request));
        return turn;
      };
      const position = async () =>
        (await store.get(study.id, principal.ownerId)).state.position.stageIndex;

      await open([textResponse('Parameters carry values in; return hands one back.')]);
      await study.send('next');
      expect(await position()).toBe(1);

      // A decision step is the learner's: its exit follows the submitted choice, not a reply.
      await open([textResponse('Two ways to build the text: an f-string, or joining pieces.')]);
      expect((await collectedFor(study.id)).openedStages).toEqual([0]);
      expect((await learningView(principal, study.id)).actions).not.toContain('next');
      await study.send('decide', { decisionId: 'format', chosen: 'format' });
      expect((await learningView(principal, study.id)).actions).toContain('next');
      await study.send('next');
      expect(await position()).toBe(2);

      await open([
        readResponse('PLAN.md'),
        toolResponse([await writeCall(study.id, 'PLAN.md', GREETING_PLAN)]),
        textResponse('Your plan is in PLAN.md.'),
      ]);
      await study.send('next');
      await open([
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', GREETING_CODE)]),
        textResponse('greeting.py now returns the greeting.'),
      ]);
      await study.send('next');
      expect(await position()).toBe(4);

      // Tests and the quiz are judged by the host; their role only explains.
      await open([textResponse('Press Run tests to check both names.')]);
      expect((await learningView(principal, study.id)).actions).toEqual(['evaluate']);
      await study.send('evaluate');
      await study.send('collect');
      expect((await collectedFor(study.id)).tests).toMatchObject({ status: 'passed' });
      await study.send('next');
      await open([textResponse('One short question about what you built.')]);
      await study.send('quiz', {
        answers: project.definition.milestones[0]!.quiz.map((question) => question.answer),
      });
      expect((await collectedFor(study.id)).quiz).toMatchObject({ passed: true, attempt: 1 });
      await study.send('next');
      expect(await position()).toBe(6);

      const recap = 'You chose an f-string, wrote greet and saw both names pass.';
      expect((await learningView(principal, study.id)).reportAvailable).toBe(false);
      await open([textResponse(recap)]);
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2, 3, 6]);
      expect(await evidenceOf(study.id, 'artifact')).toHaveLength(2);
      await study.send('next');

      const row = await store.get(study.id, principal.ownerId);
      expect(row.state.status).toBe('completed');
      expect(row.state.collected.greeting).toMatchObject({
        teachingCompleted: true,
        planReviewCompleted: true,
        codeReviewCompleted: true,
        recapCompleted: true,
        openedStages: [0, 2, 3, 6],
      });
      expect(row.state.milestones[0]).toMatchObject({
        status: 'completed',
        completedStageIndexes: [0, 1, 2, 3, 4, 5, 6],
      });
      expect((await orchestrationEvents(study.id)).slice(-4)).toEqual([
        { type: 'recap.completed', milestoneId: 'greeting' },
        { type: 'stage.completed', milestoneId: 'greeting', stageIndex: 6 },
        { type: 'milestone.completed', milestoneId: 'greeting', milestoneIndex: 0 },
        { type: 'session.completed' },
      ]);
      // The finished work is kept exactly as it stood when the learner ended the project.
      const files = { 'PLAN.md': GREETING_PLAN, 'greeting.py': GREETING_CODE };
      expect((await evidenceOf(study.id, 'artifact')).map((entry) => entry.detail)).toEqual([
        expect.objectContaining({ artifactKind: 'plan' }),
        expect.objectContaining({ artifactKind: 'code' }),
        { artifactKind: 'final', files, fingerprint: filesFingerprint(files) },
      ]);
      expect((await evidenceOf(study.id, 'artifact')).at(-1)).toMatchObject({
        actor: 'mentor',
        milestone_id: 'greeting',
        stage_index: 6,
      });
      const finished = await learningView(principal, study.id);
      expect(finished.reportAvailable).toBe(true);
      expect(finished.completedFilesAvailable).toBe(true);
      expect(finished.actions).toEqual([]);
      expect(finished.needsOpening).toBe(false);
      const report = await learningReport(principal, study.id);
      expect(report.requiredComplete).toBe(true);
      expect(report.outcomes).toEqual([
        {
          milestoneId: 'greeting',
          tests: 'passed',
          quiz: { score: 1, total: 1, attempt: 1 },
          reflected: true,
        },
      ]);
      await expect(study.send('chat')).rejects.toThrow('This project is completed.');
      await expect(study.send('next')).rejects.toThrow('This project is completed.');

      // No role was ever offered a tool for reporting progress, nor told about one.
      expect(offered).toEqual({
        0: ['set_response_language'],
        1: ['set_response_language'],
        2: ['set_response_language', 'read_file', 'write_file'],
        3: ['set_response_language', 'read_file', 'write_file', 'list_files', 'manage_file'],
        4: ['set_response_language'],
        5: ['set_response_language'],
        6: ['set_response_language', 'read_file', 'list_files'],
      });
      for (const tools of Object.values(offered))
        for (const retired of RETIRED_PROGRESS_TOOLS) expect(tools).not.toContain(retired);
      expect(prompts.length).toBeGreaterThanOrEqual(18);
      for (const prompt of prompts)
        for (const retired of RETIRED_PROGRESS_TOOLS) expect(prompt).not.toContain(retired);
      // Each step is told the tutor Skill and exactly one step Skill, in the system prompt of
      // its first request. No request fetches a Skill later.
      const stepSkills = [
        'pbl-teach',
        'pbl-decide',
        'pbl-plan',
        'pbl-code',
        'pbl-check',
        'pbl-check',
        'pbl-recap',
      ] as const;
      for (const [step, own] of stepSkills.entries()) {
        const system = systems[step]!;
        expect(system.startsWith(baseSkill('pbl-tutor'))).toBe(true);
        expect(system).toContain(baseSkill(own));
        expect(system.indexOf(baseSkill(own))).toBeGreaterThan(
          system.indexOf(project.definition.agents.commonRules!),
        );
        for (const other of [...stepSkills, 'pbl-repair', 'pbl-explanation'] as const)
          if (other !== own) expect(system).not.toContain(baseSkill(other));
      }
    });
    it('ends the turn at offered replies without asking the model again', async () => {
      const previous = process.env.OPENMAIC_PBL_V3_WHITEBOARD;
      process.env.OPENMAIC_PBL_V3_WHITEBOARD = 'true';
      onTestFinished(() => {
        if (previous === undefined) delete process.env.OPENMAIC_PBL_V3_WHITEBOARD;
        else process.env.OPENMAIC_PBL_V3_WHITEBOARD = previous;
      });
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const reply = 'A function takes a value in and hands one back. Shall we go on?';
      const opened = await enterStep(study.id, [
        [
          { type: 'text-delta', text: reply },
          {
            type: 'tool-call',
            toolCallId: randomUUID(),
            toolName: 'cue_user',
            input: { options: ['Ready', 'One more example'] },
          },
          modelFinish('tool-calls'),
        ],
        textResponse('A second reply the runner must not ask for.'),
      ]);
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      expect(opened.requests).toHaveLength(1);
      expect(opened.unused).toBe(1);
      expect(opened.tools[0]).toEqual(expect.arrayContaining(['cue_user', 'wb_open', 'wb_close']));
      // A turn offering replies has no reason to fetch the board teaching guide.
      const system = opened.systems[0]!;
      expect(system.startsWith(baseSkill('pbl-tutor'))).toBe(true);
      expect(system).not.toContain(baseSkill('pbl-explanation'));
      expect(system).toContain('wb_read({includeGuide: true})');
      expect(system.indexOf(baseSkill('pbl-teach'))).toBeGreaterThan(
        system.indexOf(project.definition.agents.commonRules!),
      );
      for (const retired of RETIRED_PROGRESS_TOOLS) {
        expect(opened.tools[0]).not.toContain(retired);
        expect(opened.systems[0]).not.toContain(retired);
      }
      const events = await agents.readEventsAfter(opened.sessionId, 0, 1000);
      expect(
        events.filter((event) => event.type === 'tool_execution_end').map((event) => event.data),
      ).toMatchObject([{ toolName: 'cue_user', isError: false }]);
      expect(await storedReplies(opened.sessionId)).toEqual([reply]);
      // The reply that carried the offer is the opening, so the exit is already there.
      expect((await collectedFor(study.id)).openedStages).toEqual([0]);
      const view = await learningView(principal, study.id);
      expect(view.actions).toContain('next');
      expect(view.messages).toEqual([{ role: 'assistant', text: reply }]);
      expect(
        view.conversation!.flatMap((entry) =>
          entry.parts.flatMap((part) => (part.kind === 'tool' ? [[part.name, part.args]] : [])),
        ),
      ).toEqual([['cue_user', { options: ['Ready', 'One more example'] }]]);

      // Offered replies with nothing said beside them are not a reply: the empty turn is
      // continued once, like any other.
      const answer = 'Here is one more: greet("Lin") hands back "Hello, Lin!".';
      const followUp = await chatTurn(study.id, 'One more example', [
        toolResponse([{ name: 'cue_user', input: { options: ['Got it', 'Still unsure'] } }]),
        textResponse(answer),
      ]);
      expect(followUp.session.status, followUp.session.error).toBe('succeeded');
      expect(followUp.requests).toHaveLength(2);
      expect(requestHostState(followUp.requests[1]!)).toContain(
        'Runtime continuation: your previous attempt at this turn ended without any text',
      );
      expect((await storedReplies(opened.sessionId)).filter(Boolean)).toEqual([reply, answer]);
    });
    // Offered replies end the turn even beside another call (a file write, a pointer, a board
    // drawing): the model is not asked again after the learner was offered their replies.
    it('ends the turn at offered replies that share a tool batch with another call', async () => {
      const previous = process.env.OPENMAIC_PBL_V3_WHITEBOARD;
      process.env.OPENMAIC_PBL_V3_WHITEBOARD = 'true';
      onTestFinished(() => {
        if (previous === undefined) delete process.env.OPENMAIC_PBL_V3_WHITEBOARD;
        else process.env.OPENMAIC_PBL_V3_WHITEBOARD = previous;
      });
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 3);
      const write = await writeCall(study.id, 'greeting.py', GREETING_CODE);
      const opened = await enterStep(study.id, [
        readResponse('greeting.py'),
        [
          { type: 'text-delta', text: 'I wrote the function. Want to try it?' },
          {
            type: 'tool-call',
            toolCallId: randomUUID(),
            toolName: write.name,
            input: write.input,
          },
          {
            type: 'tool-call',
            toolCallId: randomUUID(),
            toolName: 'cue_user',
            input: { options: ['Yes', 'Explain line 2'] },
          },
          modelFinish('tool-calls'),
        ],
        textResponse('More words after the offered replies.'),
      ]);
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      expect(
        (await agents.readEventsAfter(opened.sessionId, 0, 1000))
          .filter((event) => event.type === 'tool_execution_end')
          .map((event) => event.data),
      ).toMatchObject([
        { toolName: 'read_file', isError: false },
        { toolName: 'write_file', isError: false },
        { toolName: 'cue_user', isError: false },
      ]);
      expect(opened.requests).toHaveLength(2);
      expect(await storedReplies(opened.sessionId)).toEqual([
        '',
        'I wrote the function. Want to try it?',
      ]);
    });
    it('fails a turn whose opening could not be recorded, and records it on retry without a second reply', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const commit = LearningStore.prototype.commit;
      const failing = vi
        .spyOn(LearningStore.prototype, 'commit')
        .mockImplementation(async function (this: LearningStore, db, row, transition) {
          if (transition.events.some((event) => event.type === 'stage.opened'))
            throw new Error('progress write failed');
          return commit.call(this, db, row, transition);
        });
      onTestFinished(() => failing.mockRestore());
      const reply = 'return hands a value back to whoever called the function.';
      const first = await enterStep(study.id, [textResponse(reply)]);
      // The reply reached the learner, but the fact it establishes did not save. The turn is
      // not reported as done, so the learner is never left with a finished reply and no exit.
      expect(first.session.status).toBe('failed');
      expect(first.session.error).toContain('without recording its progress');
      expect(await storedReplies(first.sessionId)).toEqual([reply]);
      expect((await collectedFor(study.id)).openedStages ?? []).toEqual([]);
      const failed = await learningView(principal, study.id);
      expect(failed.actions).not.toContain('next');
      expect(failed.roleRun).toMatchObject({
        status: 'failed',
        failure: 'unavailable',
        canRetry: true,
      });
      expect(failed.messages).toEqual([{ role: 'assistant', text: reply }]);

      failing.mockRestore();
      await study.send('retry');
      const retried = await runTurn(first.sessionId, [
        textResponse('A second reply the runner must not ask for.'),
      ]);
      expect(retried.session.status, retried.session.error).toBe('succeeded');
      expect(retried.requests).toHaveLength(0);
      expect(await storedReplies(first.sessionId)).toEqual([reply]);
      expect((await collectedFor(study.id)).openedStages).toEqual([0]);
      const view = await learningView(principal, study.id);
      expect(view.actions).toContain('next');
      expect(view.messages).toEqual([{ role: 'assistant', text: reply }]);
    });
    it('records an opening whose worker stopped after the reply was saved, without asking the model again', async () => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const { sessionId } = (await study.send('begin')) as { sessionId: string };
      const meta = await agents.claimNextSession('stopping-worker', process.pid, {
        sessionId,
        leaseTtlMs: 30000,
        maxAttempts: 5,
      });
      const context: RunContext = { running: new Map(), shuttingDown: false };
      // The process is told to stop the moment the tutor's reply is durable, before the run
      // can record what that reply established.
      const append = agents.appendRunEvent.bind(agents);
      const saved = vi.spyOn(agents, 'appendRunEvent').mockImplementation(async (...args) => {
        const seq = await append(...args);
        const message = (args[2].data as { message?: { role?: string } }).message;
        if (
          args[0] === sessionId &&
          args[2].type === 'message_end' &&
          message?.role === 'assistant'
        ) {
          context.shuttingDown = true;
          context.running.get(sessionId)?.abort.abort();
        }
        return seq;
      });
      const reply = 'A parameter is the name a function gives the value it receives.';
      mocked.responses = [textResponse(reply)];
      try {
        await runSession(context, meta!);
      } finally {
        saved.mockRestore();
        mocked.responses = [];
      }
      const interrupted = await agents.readEventsAfter(sessionId, 0, 1000);
      expect(interrupted.some((event) => event.type === 'session_interrupted')).toBe(true);
      expect(interrupted.some((event) => event.type === 'session_end')).toBe(false);
      expect(await storedReplies(sessionId)).toEqual([reply]);
      expect((await collectedFor(study.id)).openedStages ?? []).toEqual([]);
      expect((await learningView(principal, study.id)).actions).not.toContain('next');

      const resumed = await runTurn(sessionId, [
        textResponse('A reply the runner must not ask for.'),
      ]);
      expect(resumed.session.status, resumed.session.error).toBe('succeeded');
      expect(resumed.requests).toHaveLength(0);
      expect(resumed.unused).toBe(1);
      expect(await storedReplies(sessionId)).toEqual([reply]);
      expect((await collectedFor(study.id)).openedStages).toEqual([0]);
      expect(
        (await orchestrationEvents(study.id)).filter((event) => event.type === 'stage.opened'),
      ).toHaveLength(1);
      const view = await learningView(principal, study.id);
      expect(view.actions).toContain('next');
      expect(view.messages).toEqual([{ role: 'assistant', text: reply }]);
    });
  });
  it.each(['greeting-python-lab', 'greeting-java'])(
    'completes both seven-step milestones of %s on tutor openings and learner exits',
    async (projectId) => {
      const selected = installedProject({ id: projectId, version: '1.1.0' });
      const study = await freshStudy(selected);
      const id = study.id;
      const java = projectId === 'greeting-java';
      const source = java ? 'src/Greeting.java' : 'src/greeting.py';
      const service = await SandboxService.forOwner(principal);
      const environmentId = (await store.get(id, principal.ownerId)).environment_id!;
      /** Every step is entered by the host's wakeup, never by an invented learner message. */
      const open = async (responses: ModelFrames[]) => {
        const entered = await learningView(principal, id);
        expect(entered.needsOpening).toBe(true);
        expect(entered.actions).not.toContain('next');
        const turn = await enterStep(id, responses);
        expect(turn.session.status, turn.session.error).toBe('succeeded');
        expect(turn.unused).toBe(0);
        expect(requestHostState(turn.requests[0]!)).toContain('"startedBy":"host_step_entry"');
        expect(turn.systems[0]).toContain(
          `"currentStep":"${entered.milestones![entered.state.position.milestoneIndex]!.stages[entered.state.position.stageIndex]}"`,
        );
        const events = await agents.readEventsAfter(turn.sessionId, 0, 1000);
        expect(
          events.filter(
            (event) =>
              event.type === 'pbl_stage_entered' &&
              (event.data as { stageIndex?: number; milestoneId?: string }).stageIndex ===
                entered.state.position.stageIndex &&
              (event.data as { milestoneId?: string }).milestoneId ===
                entered.state.position.milestoneId,
          ),
        ).toHaveLength(1);
        expect(
          events
            .filter((event) => event.type === 'user_message')
            .every((event) => (event.data as { pblOpening?: boolean }).pblOpening === true),
        ).toBe(true);
        return turn;
      };
      for (let milestone = 0; milestone < 2; milestone++) {
        const milestoneId = milestone ? 'normalize' : 'greeting';
        await open([textResponse(`Lesson for milestone ${milestone + 1}.`)]);
        await study.send('next');
        if (milestone === 0) {
          expect((await learningView(principal, id)).actions).not.toContain('next');
          await expect(study.send('next')).rejects.toThrow('not available');
          await study.send('decide', { decisionId: 'format', chosen: 'concat' });
          expect((await learningView(principal, id)).actions).toContain('next');
        }
        // The later milestone asks for no new choice, so its decision step is already passable.
        await study.send('next');

        const oldPlan = await service.readText(environmentId, 'PLAN.md');
        if (milestone === 1)
          await expect(
            study.send('save', {
              path: 'PLAN.md',
              text: 'Erase the previous plan',
              expectedHash: digest(oldPlan),
            }),
          ).rejects.toMatchObject({
            message: 'Preserve the approved earlier plan and append the current milestone section.',
            status: 409,
            reason: 'PBL_PLAN_EARLIER_CHANGED',
          });
        const plan =
          oldPlan +
          `\n## Milestone ${milestone + 1}\n${milestone ? 'Trim the name and preserve the greeting.' : 'Return a greeting for the supplied name.'}\n`;
        await open([
          readResponse('PLAN.md'),
          toolResponse([await writeCall(id, 'PLAN.md', plan)]),
          textResponse(`The plan for milestone ${milestone + 1} is in PLAN.md.`),
        ]);
        if (milestone === 1) {
          // Putting the earlier plan back leaves this milestone with nothing new to accept.
          await study.send('save', { path: 'PLAN.md', text: oldPlan, expectedHash: digest(plan) });
          await expect(study.send('next')).rejects.toMatchObject({
            status: 409,
            reason: 'PBL_EXIT_ARTIFACT_UNCHANGED',
          });
          await study.send('save', { path: 'PLAN.md', text: plan, expectedHash: digest(oldPlan) });
        }
        await study.send('next');
        expect((await collectedFor(id)).plan).toMatchObject({
          milestoneId,
          revision: 0,
          contentHash: digest(plan),
          contentLength: plan.length,
        });
        expect((await collectedFor(id)).planReviewCompleted).toBe(true);

        const code = java
          ? `public class Greeting { public static String greet(String name) { return "Hello, " + name${milestone ? '.trim()' : ''} + "!"; } public static void main(String[] args) { System.out.println(greet(args[0])); } }`
          : `def greet(name):\n    return f"Hello, {${milestone ? 'name.strip()' : 'name'}}!"\n`;
        const coded = await open([
          readResponse(source),
          toolResponse([await writeCall(id, source, code)]),
          toolResponse([{ name: 'run_build', input: {} }]),
          toolResponse([{ name: 'collect_build', input: {} }]),
          textResponse(`${source} is written and builds.`),
        ]);
        expect(coded.requests).toHaveLength(5);
        expect(
          (await agents.readEventsAfter(coded.sessionId, 0, 1000))
            .filter((event) => event.type === 'tool_execution_end')
            .slice(-3)
            .map((event) => event.data),
        ).toMatchObject([
          { toolName: 'write_file', isError: false },
          { toolName: 'run_build', isError: false },
          { toolName: 'collect_build', isError: false },
        ]);
        await study.send('next');
        expect((await collectedFor(id)).codeReviewCompleted).toBe(true);

        await study.send('evaluate');
        await study.send('collect');
        expect((await collectedFor(id)).tests?.status).toBe('passed');
        await study.send('next');
        await study.send('quiz', { answers: [0] });
        await study.send('next');
        await open([textResponse(`Recap of milestone ${milestone + 1}.`)]);
        expect((await collectedFor(id)).openedStages).toEqual([0, 2, 3, 6]);
        await study.send('next');
      }
      const completed = await learningView(principal, id);
      expect(completed.state.status).toBe('completed');
      expect(completed.milestones).toHaveLength(2);
      expect(completed.milestones!.every((m) => m.stages.length === 7)).toBe(true);
      expect(completed.actions).not.toContain('next');
      expect(completed.state.collected.greeting!.recapCompleted).toBe(true);
      expect(completed.state.collected.normalize!.recapCompleted).toBe(true);
      expect((await evidenceOf(id, 'artifact')).map((entry) => entry.detail.artifactKind)).toEqual([
        'plan',
        'code',
        'plan',
        'code',
        'final',
      ]);
      const before = await store.get(id, principal.ownerId);
      const report = await learningReport(principal, id);
      expect(report.requiredComplete).toBe(true);
      expect(report.outcomes).toEqual([
        {
          milestoneId: 'greeting',
          tests: 'passed',
          quiz: { score: 1, total: 1, attempt: 1 },
          reflected: true,
        },
        {
          milestoneId: 'normalize',
          tests: 'passed',
          quiz: { score: 1, total: 1, attempt: 1 },
          reflected: true,
        },
      ]);
      expect(report.evidence.filter((e) => e.kind === 'evaluation.recorded')).toHaveLength(2);
      expect(
        report.evidence.some(
          (e) => e.kind === 'artifact.recorded' && e.detail.includes('Milestone 2'),
        ),
      ).toBe(true);
      expect((await store.get(id, principal.ownerId)).revision).toBe(before.revision);
      await expect(
        learningReport({ ...principal, ownerId: 'someone-else' }, id),
      ).rejects.toMatchObject({ status: 404 });
      await expect(study.send('chat', { text: 'I want another stage' })).rejects.toThrow();
      const bindings = await store.roles(id);
      expect(bindings.filter((b) => b.role === 'mentor')).toHaveLength(1);
      expect(bindings.filter((b) => b.role === 'planner')).toHaveLength(2);
    },
    120000,
  );
  it('pins project identity and isolates learners', async () => {
    const same = await store.create(
      {
        ownerId: principal.ownerId,
        stageId: 'classroom',
        sceneId: 'scene',
        projectId: project.ref.id,
        version: project.ref.version,
      },
      startOrchestration(project.definition),
    );
    expect(same.id).toBe(studyId);
    await expect(store.get(studyId, 'learner-b')).rejects.toMatchObject({ status: 404 });
    await expect(
      commandStudy({ ...principal, ownerId: 'learner-b' }, studyId, {
        id: randomUUID(),
        revision: 0,
        type: 'next',
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
  it('rejects student advancement before the tutor has opened the step', async () => {
    await command('prepare');
    await expect(command('next')).rejects.toThrow('not available');
    await runTools('Please start.', async (config) => {
      expect(config.systemPrompt).toContain(
        JSON.stringify({ title: project.definition.title, language: project.definition.language }),
      );
      expect(config.systemPrompt).toContain(
        JSON.stringify({
          id: project.definition.milestones[0]!.id,
          title: project.definition.milestones[0]!.title,
        }),
      );
      // Nothing a role can call moves the learner on; progress is the learner's own button.
      for (const retired of RETIRED_PROGRESS_TOOLS) {
        expect(config.allowedToolNames.has(retired)).toBe(false);
        expect(config.systemPrompt).not.toContain(retired);
      }
      expect(JSON.parse(await config.liveContext()).productContext.current.exit).toMatchObject({
        showing: false,
      });
    });
    // A claimed turn that delivered no reply established nothing.
    expect((await collectedFor(studyId)).openedStages ?? []).toEqual([]);
    await expect(command('next')).rejects.toThrow('not available');
  });

  it('retries a chat receipt without duplicating a student turn', async () => {
    const before = await store.get(studyId, principal.ownerId);
    const input = {
      id: randomUUID(),
      revision: before.revision,
      type: 'chat',
      text: 'Please start.',
    };
    const first = (await commandStudy(principal, studyId, input)) as { sessionId: string };
    const after = await store.get(studyId, principal.ownerId);
    const binding = await store.binding(first.sessionId);
    expect(await commandStudy(principal, studyId, input)).toEqual(first);
    expect((await store.get(studyId, principal.ownerId)).revision).toBe(after.revision);
    expect((await store.binding(first.sessionId))?.feedback_seq).toBe(binding?.feedback_seq);
    await expect(
      commandStudy(principal, studyId, { ...input, text: 'Different request' }),
    ).rejects.toThrow('different operation');
    const meta = await agents.claimNextSession('receipt-worker', process.pid, {
      sessionId: first.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const abort = new AbortController();
    const config = await teachingRunnerConfig({
      sessionId: first.sessionId,
      ownerId: principal.ownerId,
      workerId: 'receipt-worker',
      attempt: meta!.attempt,
      signal: abort.signal,
    });
    abort.abort();
    await expect(
      invoke(config, 'set_response_language', { locale: 'en-US', source: 'conversation' }),
    ).rejects.toThrow('cancelled');
    // This shared study goes on to a full journey; leave no input waiting for a later run.
    await agents.markUserMessageDelivered(
      first.sessionId,
      'receipt-worker',
      meta!.attempt,
      (await agents.listUserMessages(first.sessionId)).at(-1)!.seq,
    );
    await agents.finishSession(first.sessionId, 'receipt-worker', {
      status: 'succeeded',
      expectedAttempt: meta!.attempt,
    });
  });
  it('keeps earlier replies in history while marking only the active step for the companion', async () => {
    const study = await freshStudy();
    onTestFinished(() => releasePreparationFixtures([study.id]));
    const previous: string[] = [];
    const currentWords = async () => {
      const entries =
        (await learningView(principal, study.id, { passive: true })).conversation ?? [];
      const words = (entry: (typeof entries)[number]) =>
        entry.parts.flatMap((part) => (part.kind === 'text' ? [part.text] : []));
      expect(entries.flatMap(words)).toEqual(expect.arrayContaining(previous));
      return entries.filter((entry) => entry.currentStage).flatMap(words);
    };
    // The implementation is by the coder; both the quiz and recap belong to the mentor.
    for (const index of [3, 5, 6]) {
      const row = await store.get(study.id, principal.ownerId);
      row.state.position.stageIndex = index;
      row.state.milestones[0]!.stageIndex = index;
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      expect(await currentWords()).toEqual([]);
      const { sessionId } = (await study.send('begin')) as { sessionId: string };
      expect(await currentWords()).toEqual([]);
      const worker = 'companion-worker';
      const claim = await agents.claimNextSession(worker, process.pid, {
        sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      const text = 'Instructions for step ' + index;
      await agents.appendRunEvent(sessionId, worker, {
        ts: Date.now(),
        attempt: claim!.attempt,
        type: 'message_end',
        data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
      });
      await agents.finishSession(sessionId, worker, {
        status: 'succeeded',
        expectedAttempt: claim!.attempt,
      });
      expect(await currentWords()).toEqual([text]);
      previous.push(text);
    }
  });

  it('opens each stage once without fabricating student feedback', async () => {
    const study = await freshStudy();
    const original = await store.get(study.id, principal.ownerId);
    expect(original.state.position.stageIndex).toBe(0);
    const started = (await study.send('begin')) as { sessionId: string };
    const state = await store.get(study.id, principal.ownerId);
    expect(state.state.position).toEqual(original.state.position);
    const initial = await agents.readEventsAfter(started.sessionId, 0, 100);
    expect(initial.filter((event) => event.type === 'pbl_stage_entered')).toHaveLength(1);
    expect(
      initial.filter((event) => event.type === 'user_message').map((event) => event.data),
    ).toMatchObject([{ pblOpening: true }]);
    expect(await study.send('begin')).toEqual({ alreadyStarted: true });
    expect(
      await commandStudy(principal, study.id, {
        id: randomUUID(),
        revision: original.revision,
        type: 'begin',
      }),
    ).toEqual({ alreadyStarted: true });
    expect(
      (await learningView(principal, study.id)).conversation?.some(
        (entry) => entry.speaker === 'user',
      ),
    ).toBe(false);
    const meta = await agents.claimNextSession('opening-worker', process.pid, {
      sessionId: started.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const config = await teachingRunnerConfig({
      sessionId: started.sessionId,
      ownerId: principal.ownerId,
      workerId: 'opening-worker',
      attempt: meta!.attempt,
      signal: new AbortController().signal,
    });
    expect(config.initialContext).toContain('"startedBy":"host_step_entry"');
    expect(config.historyWindow).toMatchObject({ automaticEntry: true, studentTurns: 1 });
    // The entry reply of a talking step starts at once.
    expect(config.thinkingConfig()).toEqual({ mode: 'disabled' });
    // The host's wakeup is not a learner message, so it cannot set the learner's language.
    await expect(
      invoke(config, 'set_response_language', { locale: 'en-US', source: 'conversation' }),
    ).rejects.toThrow('A real learner message is required');
    await agents.finishSession(started.sessionId, 'opening-worker', {
      status: 'succeeded',
      expectedAttempt: meta!.attempt,
    });
    expect(await study.send('begin')).toEqual({ alreadyStarted: true });
    expect((await learningView(principal, study.id)).actions).not.toContain('next');
    // A real message after the automatic entry is the learner's own turn.
    await study.send('chat');
    const reply = await agents.claimNextSession('reply-worker', process.pid, {
      sessionId: started.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const replyConfig = await teachingRunnerConfig({
      sessionId: started.sessionId,
      ownerId: principal.ownerId,
      workerId: 'reply-worker',
      attempt: reply!.attempt,
      signal: new AbortController().signal,
    });
    expect(replyConfig.initialContext).toContain('"startedBy":"learner_message"');
    expect(replyConfig.historyWindow).toMatchObject({ automaticEntry: false, studentTurns: 2 });
    expect(replyConfig.thinkingConfig()).toEqual({ mode: 'enabled', effort: 'low', level: 'low' });
    await agents.finishSession(started.sessionId, 'reply-worker', {
      status: 'succeeded',
      expectedAttempt: reply!.attempt,
    });
  });
  it('hides automatic stage inputs in reports while preserving tutor replies and real learner messages', async () => {
    const study = await freshStudy();
    const opening = 'This project builds a greeting. What do you think it should say?';
    const started = await enterStep(study.id, [textResponse(opening)]);
    expect(started.session.status, started.session.error).toBe('succeeded');
    const before = await store.get(study.id, principal.ownerId);
    const events = await agents.readEventsAfter(started.sessionId, 0, 100);
    expect(events.some((entry) => (entry.data as { pblOpening?: boolean }).pblOpening)).toBe(true);

    // A report is for finished projects; reading its evidence changes nothing.
    await expect(learningReport(principal, study.id)).rejects.toMatchObject({ status: 409 });
    await expect(
      generateLearningReport(principal, study.id, new AbortController().signal),
    ).rejects.toMatchObject({ status: 409 });
    const opened = await learningEvidence(principal, study.id);
    expect(opened.conversations[0]!.messages).toEqual([
      expect.objectContaining({ role: 'assistant', text: opening }),
    ]);
    expect(JSON.stringify(opened)).not.toContain('System stage entry:');
    expect(opened.facts).toMatchObject({ learnerTurns: 0, assistantTurns: 1 });
    expect(await store.get(study.id, principal.ownerId)).toEqual(before);
    expect(await agents.readEventsAfter(started.sessionId, 0, 100)).toEqual(events);

    const text = 'What does System stage entry mean?';
    const answer = 'It is how the workbench tells me you arrived at a step.';
    await chatTurn(study.id, text, [textResponse(answer)]);
    const answered = await learningEvidence(principal, study.id);
    expect(answered.conversations[0]!.messages).toEqual([
      expect.objectContaining({ role: 'assistant', text: opening }),
      expect.objectContaining({ role: 'user', text }),
      expect.objectContaining({ role: 'assistant', text: answer }),
    ]);
    expect(answered.facts).toMatchObject({ learnerTurns: 1, assistantTurns: 2 });
    await expect(
      learningReport({ ...principal, ownerId: 'another-owner' }, study.id),
    ).rejects.toMatchObject({ status: 404 });
    await agents.softDeleteSession(started.sessionId, principal.ownerId);
  });
  // The next cases read stored conversations in which a tutor's reply was registered through a
  // tool and published as a `pbl_learner_handoff` event. The runtime writes no such records,
  // but learners returning to work that has them must still see what their tutor said.
  it('counts a legacy tool-delivered reply once and keeps canonical report dialogue consistent with the workbench', async () => {
    const study = await freshStudy();
    const started = (await study.send('begin')) as { sessionId: string };
    const question = 'Read the current plan, then tell me whether it matches your choice.';
    await agents.appendControlEvent(started.sessionId, {
      ts: Date.now(),
      type: 'message_end',
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'A draft prelude which was superseded.' }],
        },
      },
    });
    await agents.appendControlEvent(started.sessionId, {
      ts: Date.now(),
      type: 'pbl_learner_handoff',
      data: { question, canonical: true, toolCallId: 'canonical-report-review' },
    });
    const report = await learningEvidence(principal, study.id);
    expect(
      report.conversations
        .flatMap((c) => c.messages)
        .filter((m) => m.role === 'assistant')
        .map((m) => m.text),
    ).toEqual([question]);
    expect(report.facts).toMatchObject({ learnerTurns: 0, assistantTurns: 1 });
  });
  it('still shows a stored tool-registered conversation in the workbench and the report', async () => {
    const study = await freshStudy();
    onTestFinished(() => releasePreparationFixtures([study.id]));
    const { sessionId } = (await study.send('begin')) as { sessionId: string };
    const response =
      'A function hands a value back with return.\n\nWhat does greet hand back to its caller?';
    const answer = 'It hands back the greeting text.';
    const support = 'Open greeting.py from the Project files tree to see it.';
    // A stored conversation of that shape: a registered reply as its tool call, the atomic
    // handoff that survived a crash and the tool's display receipt; then the learner's answer
    // and a help reply delivered through its own tool.
    for (const [type, data] of [
      [
        'tool_execution_start',
        { toolName: 'request_skill_review', toolCallId: 'legacy-review', args: { response } },
      ],
      ['pbl_learner_handoff', { question: response, canonical: true, toolCallId: 'legacy-review' }],
      [
        'tool_execution_end',
        {
          toolName: 'request_skill_review',
          toolCallId: 'legacy-review',
          isError: false,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ canonical: true, response }) }],
          },
        },
      ],
      ['user_message', { text: answer }],
      [
        'tool_execution_start',
        { toolName: 'respond_to_learner', toolCallId: 'legacy-support', args: {} },
      ],
      ['pbl_learner_handoff', { question: support, kind: 'support', toolCallId: 'legacy-support' }],
      [
        'tool_execution_end',
        {
          toolName: 'respond_to_learner',
          toolCallId: 'legacy-support',
          isError: false,
          result: { content: [{ type: 'text', text: JSON.stringify({ response: support }) }] },
        },
      ],
      ['session_end', { status: 'succeeded' }],
    ] as const)
      await agents.appendControlEvent(sessionId, { ts: Date.now(), type, data });
    await pool.query("UPDATE agent_sessions SET status='succeeded' WHERE id=$1", [sessionId]);
    const view = await learningView(principal, study.id, { passive: true });
    expect(view.messages).toEqual([
      { role: 'assistant', text: response },
      { role: 'user', text: answer },
      { role: 'assistant', text: support },
    ]);
    const parts = view.conversation!.flatMap((entry) => entry.parts);
    expect(parts.flatMap((part) => (part.kind === 'text' ? [part.text] : []))).toEqual([
      response,
      answer,
      support,
    ]);
    expect(
      parts.flatMap((part) => (part.kind === 'tool' ? [[part.name, part.status]] : [])),
    ).toEqual([
      ['request_skill_review', 'succeeded'],
      ['respond_to_learner', 'succeeded'],
    ]);
    const evidence = await learningEvidence(principal, study.id);
    expect(evidence.conversations[0]!.messages).toEqual([
      expect.objectContaining({ role: 'assistant', text: response }),
      expect.objectContaining({ role: 'user', text: answer }),
      expect.objectContaining({ role: 'assistant', text: support }),
    ]);
    expect(evidence.facts).toMatchObject({ learnerTurns: 1, assistantTurns: 2 });
    // Those records are history. They are not the host fact that opens a step.
    expect((await collectedFor(study.id)).openedStages ?? []).toEqual([]);
  });
  it('counts distinct failed runs even when attended retries reuse the same attempt', async () => {
    const study = await unpreparedStudy();
    const sessionId = `report-runs-${randomUUID()}`;
    await agents.createSession({
      id: sessionId,
      ownerId: principal.ownerId,
      stageId: 'report-course',
      prompt: 'Report fixture',
      status: 'succeeded',
    });
    await pool.query(
      "INSERT INTO pbl_v3_roles(session_id,study_id,role,context_key,stage_key) VALUES($1,$2,'discussion','greeting','greeting:0')",
      [sessionId, study.id],
    );
    const events = [
      ['user_message', { text: 'First turn' }],
      ['session_start', {}],
      ['session_interrupted', {}],
      ['session_end', { status: 'failed' }],
      ['pbl_turn_retried', {}],
      ['session_resumed', {}],
      ['session_end', { status: 'failed' }],
      ['user_message', { text: 'Another turn' }],
      ['session_resumed', {}],
      ['session_end', { status: 'failed' }],
    ] as const;
    for (const [index, [type, data]] of events.entries())
      await pool.query(
        'INSERT INTO agent_session_events(session_id,seq,ts,attempt,type,data) VALUES($1,$2::integer,$2::integer,1,$3,$4)',
        [sessionId, index + 1, type, JSON.stringify(data)],
      );
    expect((await learningEvidence(principal, study.id)).facts).toMatchObject({
      interruptedRuns: 3,
      learnerTurns: 2,
    });
  });
  it.each(
    [
      { label: 'same-attempt resume', attempts: [1, 1], admitted: true },
      { label: 'worker reclaim', attempts: [1, 2], admitted: true },
      { label: 'several unattended recoveries', attempts: [1, 2, 3], admitted: true },
      { label: 'legacy opening without an admission marker', attempts: [1, 2], admitted: false },
    ].flatMap((scenario) => [1, 2].map((sessions) => ({ ...scenario, sessions }))),
  )(
    'counts $label once per admitted run (sessions: $sessions)',
    async ({ attempts, admitted, sessions }) => {
      const study = await unpreparedStudy();
      for (let role = 0; role < sessions; role++) {
        const sessionId = `report-resume-${randomUUID()}`;
        await agents.createSession({
          id: sessionId,
          ownerId: principal.ownerId,
          stageId: 'report-course',
          prompt: 'Report recovery fixture',
          status: 'succeeded',
        });
        await pool.query(
          "INSERT INTO pbl_v3_roles(session_id,study_id,role,context_key,stage_key) VALUES($1,$2,'discussion',$3,'greeting:0')",
          [sessionId, study.id, `recovery-${role}`],
        );
        let seq = 0;
        const append = async (
          type: string,
          attempt: number,
          data: Record<string, unknown> = {},
        ) => {
          await pool.query(
            'INSERT INTO agent_session_events(session_id,seq,ts,attempt,type,data) VALUES($1,$2::integer,$2::integer,$3,$4,$5)',
            [sessionId, ++seq, attempt, type, JSON.stringify(data)],
          );
        };
        if (admitted) await append('user_message', 0, { text: 'Review the current work.' });
        await append('session_start', attempts[0]!);
        for (let claim = 0; claim < attempts.length - 1; claim++) {
          await append('session_interrupted', attempts[claim]!, { reason: 'runner shutdown' });
          await append('session_resumed', attempts[claim + 1]!, { reason: 'crash' });
        }
        await append('session_end', attempts.at(-1)!, { status: 'failed' });
      }
      expect((await learningEvidence(principal, study.id)).facts).toMatchObject({
        interruptedRuns: sessions,
        learnerTurns: admitted ? sessions : 0,
      });
    },
  );
  it.each([
    { bindings: 1, automaticOpening: false },
    { bindings: 3, automaticOpening: false },
    { bindings: 1000, automaticOpening: false },
    { bindings: 1000, automaticOpening: true },
  ])(
    'preserves the oldest learner message in bounded two-ended report samples ($bindings bindings, opening: $automaticOpening)',
    async ({ bindings, automaticOpening }) => {
      const study = await unpreparedStudy();
      const prefix = `sample-${randomUUID()}-`;
      await pool.query(
        `INSERT INTO agent_sessions(id,owner_id,prompt,stage_id,status,updated_at)
       SELECT $1 || g,$2,'Report sample','report-course','succeeded',
         now() + CASE WHEN g=1 THEN interval '1 hour' ELSE interval '0' END
       FROM generate_series(1,$3::int) g`,
        [prefix, principal.ownerId, bindings],
      );
      await pool.query(
        `INSERT INTO pbl_v3_roles(session_id,study_id,role,context_key,stage_key)
       SELECT $1 || g,$2,'discussion','sample-' || g,'sample:0' FROM generate_series(1,$3::int) g`,
        [prefix, study.id, bindings],
      );
      await pool.query(
        `INSERT INTO agent_session_events(session_id,seq,ts,attempt,type,data)
       SELECT $1,g,g,0,'user_message',jsonb_build_object('text','learner-' || g,
         'pblOpening',g=1 AND $2::boolean)
       FROM generate_series(1,1002) g`,
        [prefix + '1', automaticOpening],
      );
      const report = await learningEvidence(principal, study.id);
      const retained = report.conversations.find((c) => c.milestone === 'sample-1')!;
      const allowance = Math.floor(1000 / bindings);
      expect(retained.truncated).toBe(true);
      expect(retained.messages).toHaveLength(allowance);
      expect(retained.messages[0]?.text).toBe(automaticOpening ? 'learner-2' : 'learner-1');
      if (allowance > 1) expect(retained.messages.at(-1)?.text).toBe('learner-1002');
      expect(report.facts?.learnerTurns).toBe(automaticOpening ? 1001 : 1002);
      expect(
        (
          await pool.query(
            'SELECT count(*)::int AS n FROM agent_session_events WHERE session_id=$1',
            [prefix + '1'],
          )
        ).rows[0].n,
      ).toBe(1002);
    },
    20000,
  );

  it.each([0, 40000])(
    'resolves legacy canonical dialogue before bounded report sampling (padding: %s)',
    async (padding) => {
      const study = await unpreparedStudy();
      const prefix = `canonical-sample-${randomUUID()}-`;
      await pool.query(
        `INSERT INTO agent_sessions(id,owner_id,prompt,stage_id,status,updated_at)
      SELECT $1||g,$2,'Report','report','succeeded',now()+CASE WHEN g=1 THEN interval '1 hour' ELSE interval '0' END
      FROM generate_series(1,100) g`,
        [prefix, principal.ownerId],
      );
      await pool.query(
        `INSERT INTO pbl_v3_roles(session_id,study_id,role,context_key,stage_key)
      SELECT $1||g,$2,'discussion','canonical-'||g,'canonical:0' FROM generate_series(1,100) g`,
        [prefix, study.id],
      );
      await pool.query(
        `INSERT INTO agent_session_events(session_id,seq,ts,attempt,type,data)
      SELECT $1,g,g,0,CASE WHEN g=1 OR g>502 THEN 'user_message' WHEN g=502 THEN 'pbl_learner_handoff' ELSE 'message_end' END,
      CASE WHEN g=1 THEN jsonb_build_object('text','automatic opening','pblOpening',true)
        WHEN g=502 THEN jsonb_build_object('question','CANONICAL response '||repeat('x',$2::int),'canonical',true,'toolCallId','committed')
        WHEN g>502 THEN jsonb_build_object('text','Learner '||g)
        ELSE jsonb_build_object('message',jsonb_build_object('role','assistant','content',jsonb_build_array(jsonb_build_object('type','text','text','SUPERSEDED draft '||g)))) END
      FROM generate_series(1,1102) g`,
        [prefix + '1', padding],
      );
      const report = await learningEvidence(principal, study.id);
      const conversation = report.conversations.find((c) => c.milestone === 'canonical-1')!;
      expect(conversation.messages.some((m) => m.text.startsWith('CANONICAL response'))).toBe(true);
      expect(JSON.stringify(report.conversations)).not.toContain('SUPERSEDED');
      expect(conversation.truncated).toBe(true);
      expect(conversation.messages.length).toBeLessThanOrEqual(10);
    },
  );
  it('does not let invisible SDK message_end frames displace the visible opening', async () => {
    const study = await unpreparedStudy();
    const prefix = `hidden-sample-${randomUUID()}-`;
    await pool.query(
      `INSERT INTO agent_sessions(id,owner_id,prompt,stage_id,status,updated_at)
      SELECT $1||g,$2,'Report','report','succeeded',now()+CASE WHEN g=1 THEN interval '1 hour' ELSE interval '0' END
      FROM generate_series(1,100) g`,
      [prefix, principal.ownerId],
    );
    await pool.query(
      `INSERT INTO pbl_v3_roles(session_id,study_id,role,context_key,stage_key)
      SELECT $1||g,$2,'discussion','hidden-'||g,'hidden:0' FROM generate_series(1,100) g`,
      [prefix, study.id],
    );
    await pool.query(
      `INSERT INTO agent_session_events(session_id,seq,ts,attempt,type,data)
      SELECT $1,g,g,0,CASE WHEN g=1 OR g>101 THEN 'user_message' ELSE 'message_end' END,
      CASE WHEN g=1 THEN jsonb_build_object('text','system opening','pblOpening',true)
        WHEN g>101 THEN jsonb_build_object('text','VISIBLE learner '||g)
        ELSE jsonb_build_object('message',jsonb_build_object('role',CASE WHEN g%3=0 THEN 'user' WHEN g%3=1 THEN 'toolResult' ELSE 'assistant' END,
          'content',jsonb_build_array(jsonb_build_object('type','toolCall','name','read_file')))) END
      FROM generate_series(1,120) g`,
      [prefix + '1'],
    );
    const report = await learningEvidence(principal, study.id);
    expect(report.conversations.find((c) => c.milestone === 'hidden-1')?.messages[0]?.text).toBe(
      'VISIBLE learner 102',
    );
  });
  it.each(
    [
      { from: 'zh-CN', to: 'en-US' },
      { from: 'en-US', to: 'zh-CN' },
      { from: 'ja-JP', to: 'fr-FR' },
    ].flatMap((locales) =>
      (['failed', 'cancelled'] as const).map((status) => ({ ...locales, status })),
    ),
  )(
    'uses the explicit retry UI locale after $status from $from to $to without adding learner evidence',
    async ({ status, from, to }) => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const send = async (type: string, uiLocale: string) =>
        commandStudy(principal, study.id, {
          id: randomUUID(),
          revision: (await store.get(study.id, principal.ownerId)).revision,
          type,
          uiLocale,
        });
      const queued = (await send('begin', from)) as { sessionId: string };
      const first = await agents.claimNextSession('locale-worker', process.pid, {
        sessionId: queued.sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      const assertLocale = async (attempt: number, locale: string) => {
        const config = await teachingRunnerConfig({
          sessionId: queued.sessionId,
          ownerId: principal.ownerId,
          workerId: 'locale-worker',
          attempt,
          signal: new AbortController().signal,
        });
        expect(config.systemPrompt.match(/"uiLocale":"([^"]+)"/)?.[1]).toBe(locale);
        expect(config.historyWindow.automaticEntry).toBe(true);
        expect(
          config.systemPrompt.includes(
            `"visibleLabels":${JSON.stringify(visibleProductLabels(locale, 'dialogue'))}`,
          ),
        ).toBe(true);
      };
      await assertLocale(first!.attempt, from);
      await agents.finishSession(queued.sessionId, 'locale-worker', {
        status,
        expectedAttempt: first!.attempt,
      });
      const inputs = await listAgentUserMessages(agents, queued.sessionId);
      await send('retry', to);
      const retry = await agents.claimNextSession('locale-worker', process.pid, {
        sessionId: queued.sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      try {
        await assertLocale(retry!.attempt, to);
        expect(await listAgentUserMessages(agents, queued.sessionId)).toEqual(inputs);
      } finally {
        await agents.finishSession(queued.sessionId, 'locale-worker', {
          status: 'cancelled',
          expectedAttempt: retry!.attempt,
        });
      }
    },
  );
  it.each([false, true])(
    'preserves completed analysis across application restoration (in-flight: %s)',
    async (inFlight) => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const row = await store.get(study.id, principal.ownerId);
      row.state.status = 'completed';
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      mocked.reportAnalysis.mockReset();
      let finish!: (value: { findings: never[]; omitted: boolean }) => void;
      mocked.reportAnalysis.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const generating = generateLearningReport(principal, study.id, new AbortController().signal);
      await vi.waitFor(() => expect(mocked.reportAnalysis).toHaveBeenCalledTimes(1));
      if (!inFlight) {
        finish({ findings: [], omitted: false });
        await generating;
      }
      await ageStudy(study.id);
      await maintainStudy(store, study.id, principal.ownerId);
      await study.send('prepare');
      if (inFlight) {
        finish({ findings: [], omitted: false });
        await generating;
      }
      const restored = await store.get(study.id, principal.ownerId);
      const report = await learningReport(principal, study.id);
      expect(restored.state.status).toBe('completed');
      expect(report.analysis?.status).toBe('ready');
      expect(report.revision).toBe(restored.revision);
      expect(
        (await generateLearningReport(principal, study.id, new AbortController().signal)).analysis
          ?.status,
      ).toBe('ready');
      expect(mocked.reportAnalysis).toHaveBeenCalledTimes(1);
    },
  );

  async function registerStudyCourse(stageId: string) {
    const documents = new PgDocumentStore<
      import('@/lib/types/stage').Scene,
      import('@/lib/types/stage').Stage
    >(pool, { withTransaction: (fn) => store.transaction(fn) });
    await documents.saveDocument({
      stage: { id: stageId, name: 'Programming project', createdAt: 1, updatedAt: 1 },
      scenes: [],
    });
    await claimStageMeta(pool, stageId, principal.ownerId);
  }

  async function completedStudyWithoutSandbox() {
    const { id } = await unpreparedStudy();
    const row = await store.get(id, principal.ownerId);
    await registerStudyCourse(row.stage_id);
    row.state.status = 'completed';
    return store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
  }

  it('settles an admitted evaluation interrupted before sandbox dispatch without retrying it', async () => {
    const { submitStudyAction } = await import('@/lib/server/pbl-v3/study-service');
    await ensureRuntimeCommandSchema(pool);
    const study = await freshStudy();
    releaseStudyEnvironments(study.id);
    await advanceTo(study.id, 4);
    const before = await store.get(study.id, principal.ownerId);
    await registerStudyCourse(before.stage_id);
    const request = { type: 'evaluate', id: randomUUID(), revision: before.revision };
    const dispatch = vi
      .spyOn(SandboxService.prototype, 'startCommand')
      .mockRejectedValueOnce(new Error('Interrupted before dispatch'));
    onTestFinished(() => dispatch.mockRestore());
    const submit = () => submitStudyAction(principal, study.id, request);
    const { receipt } = await submit();
    expect(receipt).toMatchObject({ id: study.id, duplicate: false });
    expect((await store.get(study.id, principal.ownerId)).evaluation?.id).toBe(request.id);
    expect(
      (
        await pool.query('SELECT 1 FROM sandbox_commands WHERE environment_id=$1 AND id=$2', [
          before.environment_id,
          request.id,
        ])
      ).rowCount,
    ).toBe(0);

    await maintainLearningEnvironments();
    const after = await store.get(study.id, principal.ownerId);
    expect(after.evaluation).toBeNull();
    expect(after.state.position).toEqual(before.state.position);
    expect(after.state.collected.greeting?.tests).toMatchObject({
      id: request.id,
      status: 'error',
      failureKind: 'infrastructure',
    });
    expect((await submit()).receipt).toEqual({ ...receipt, duplicate: true });
    expect(dispatch).toHaveBeenCalledOnce();
    expect((await store.get(study.id, principal.ownerId)).state).toEqual(after.state);
  });

  it.each(['compile', 'evaluate'])(
    'collects %s without a client before the next ordinary maintenance tick',
    async (type) => {
      const { startLearningLifecycle } = await import('@/lib/server/pbl-v3/lifecycle-schedule');
      const { submitStudyAction } = await import('@/lib/server/pbl-v3/study-service');
      await ensureRuntimeCommandSchema(pool);
      const lab = installedProject({ id: 'greeting-python-lab', version: '1.1.0' });
      const fresh = await freshStudy(type === 'compile' ? lab : project);
      releaseStudyEnvironments(fresh.id);
      if (type === 'compile') {
        const row = await store.get(fresh.id, principal.ownerId);
        const index = lab.definition.milestones[0]!.stages.findIndex(
          (stage) => stage.kind === 'produce' && stage.writes === 'code',
        );
        row.state.position.stageIndex = row.state.milestones[0]!.stageIndex = index;
        await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      } else await advanceTo(fresh.id, 4);
      const before = await store.get(fresh.id, principal.ownerId);
      await registerStudyCourse(before.stage_id);
      await pool.query(
        "UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp() WHERE state<>'destroyed'",
      );
      const request = { type, id: randomUUID(), revision: before.revision };
      const running = {
        id: request.id,
        state: 'running' as const,
        stdout: '',
        stderr: '',
        exitCode: null,
        truncated: false,
      };
      // A regular pass can claim the new execution while dispatch still
      // holds both locks. Lose its response before the worker sees it running.
      const read = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'readCommand')
        .mockImplementationOnce(async () => {
          await schedule.runNow();
          throw new Error('Interrupted after dispatch');
        })
        .mockResolvedValueOnce(running);
      const schedule = startLearningLifecycle()!;
      try {
        const { receipt } = await submitStudyAction(principal, fresh.id, request);
        expect(receipt).toMatchObject({ id: fresh.id, duplicate: false });
        const renewed = () => mocked.renewals.filter((id) => id === before.environment_id).length;
        const initialRenewals = renewed();
        await vi.waitFor(
          async () => {
            expect((await store.get(fresh.id, principal.ownerId)).evaluation).toBeNull();
          },
          { timeout: 8_000 },
        );
        const after = await store.get(fresh.id, principal.ownerId);
        expect(after.state.position).toEqual(before.state.position);
        expect(renewed() - initialRenewals).toBeLessThanOrEqual(1);
        expect((await submitStudyAction(principal, fresh.id, request)).receipt).toEqual({
          ...receipt,
          duplicate: true,
        });
        if (type === 'evaluate')
          expect(after.state.collected.greeting?.tests).toMatchObject({
            id: request.id,
            status: 'passed',
          });
        else {
          const { rows } = await pool.query(
            'SELECT result FROM pbl_v3_commands WHERE study_id=$1 AND id=$2',
            [fresh.id, `build:${request.id}`],
          );
          expect(rows[0].result.passed).toBe(true);
        }
      } finally {
        await schedule.stop();
        read.mockRestore();
      }
    },
    15_000,
  );

  it('collects two finished tests on the next shared wake with one maintenance slot', async () => {
    const { submitStudyAction } = await import('@/lib/server/pbl-v3/study-service');
    await ensureRuntimeCommandSchema(pool);
    const ids: string[] = [];
    const before = pool.options.max;
    pool.options.max = 10; // Default pool: one maintenance slot, one interactive slot.
    onTestFinished(() => {
      pool.options.max = before;
      return releasePreparationFixtures(ids);
    });
    await pool.query(
      "UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp() WHERE state<>'destroyed'",
    );
    for (let i = 0; i < 2; i++) {
      const { id } = await freshStudy();
      ids.push(id);
      await advanceTo(id, 4);
      const row = await store.get(id, principal.ownerId);
      await registerStudyCourse(row.stage_id);
      await expect(
        submitStudyAction(principal, id, {
          type: 'evaluate',
          id: randomUUID(),
          revision: row.revision,
        }),
      ).resolves.toMatchObject({ result: { state: 'exited' } });
    }
    const wake = vi.fn();
    const scan = createLearningLifecyclePass(maintainStudy, undefined, wake);
    // An unrelated learner operation occupies the first pass. The next one
    // should drain both results without waiting for the ordinary timer.
    await store.exclusive(randomUUID(), () => scan(true));
    expect(wake).toHaveBeenCalledOnce();
    await scan(true);
    for (const id of ids) {
      const row = await store.get(id, principal.ownerId);
      expect(row.evaluation).toBeNull();
      expect(row.state.collected.greeting?.tests?.status).toBe('passed');
    }
    expect(wake).toHaveBeenCalledOnce();
  });

  it('archives a withdrawn idle workspace without grading its pending test on a fast pass', async () => {
    const { submitStudyAction } = await import('@/lib/server/pbl-v3/study-service');
    await ensureRuntimeCommandSchema(pool);
    const { id } = await freshStudy();
    onTestFinished(() => releasePreparationFixtures([id]));
    await advanceTo(id, 4);
    const row = await store.get(id, principal.ownerId);
    await registerStudyCourse(row.stage_id);
    await submitStudyAction(principal, id, {
      type: 'evaluate',
      id: randomUUID(),
      revision: row.revision,
    });
    const submitted = await store.get(id, principal.ownerId);
    await pool.query(
      "UPDATE stage_meta SET owner_id='other-author', deleted_at=now() WHERE stage_id=$1",
      [row.stage_id],
    );
    await ageStudy(id);
    const service = await SandboxService.forOwner(principal);
    await createLearningLifecyclePass()(true);
    expect((await service.get(row.environment_id!)).state).toBe('destroyed');
    expect(await service.checkpoint(row.environment_id!)).not.toBeNull();
    const saved = await pool.query('SELECT state,revision FROM pbl_v3_studies WHERE id=$1', [id]);
    expect(saved.rows[0]).toEqual({ state: submitted.state, revision: submitted.revision });
  });

  it('recovers one expired report from its saved input without a sandbox or client', async () => {
    const row = await completedStudyWithoutSandbox();
    expect(row.environment_id).toBeNull();
    let caller: ServiceCaller | undefined;
    mocked.reportAnalysis.mockReset().mockImplementation(async () => {
      caller = callerScope()?.caller;
      return { findings: [], omitted: false };
    });
    const signal = new AbortController().signal;
    // Drop the scheduled callback as if the process stopped after committing the claim.
    await generateLearningReport(principal, row.id, signal, () => {});
    await recoverLearningReport();
    expect(mocked.reportAnalysis).not.toHaveBeenCalled();
    const {
      rows: [saved],
    } = await pool.query(
      "UPDATE pbl_v3_reports SET updated_at=now()-interval '3 minutes' WHERE study_id=$1 RETURNING document",
      [row.id],
    );
    expect((await learningReport(principal, row.id)).analysis?.status).toBe('generating');
    expect(mocked.reportAnalysis).not.toHaveBeenCalled();
    await Promise.all([recoverLearningReport(), recoverLearningReport()]);
    await recoverLearningReport();
    expect(mocked.reportAnalysis).toHaveBeenCalledOnce();
    expect(mocked.reportAnalysis.mock.calls[0][1]).toEqual(saved.document);
    expect(caller).toEqual({ ownerId: principal.ownerId, courseId: row.stage_id });
    expect((await learningReport(principal, row.id)).analysis?.status).toBe('ready');
  });

  it('replays the report receipt after failure and requires a new key for another attempt', async () => {
    const { pblReportHandlers } = await import('@/runtime/handlers/pbl-report');
    await ensureRuntimeCommandSchema(pool);
    const row = await completedStudyWithoutSandbox();
    mocked.reportAnalysis
      .mockReset()
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce({ findings: [], omitted: false });
    const key = randomUUID();
    const context = {
      caller: { principal, channel: 'local' as const },
      params: { id: row.id },
      signal: new AbortController().signal,
      body: undefined,
      query: undefined,
      headers: {},
      afterSeq: 0,
    };
    const submit = (idempotencyKey: string) =>
      pblReportHandlers.requestPblReport({ ...context, idempotencyKey });
    const read = () => pblReportHandlers.getPblReport({ ...context, idempotencyKey: undefined });
    expect(await read()).toMatchObject({
      status: 200,
      body: { studyId: row.id, analysis: { status: 'not_generated' } },
    });
    expect(mocked.reportAnalysis).not.toHaveBeenCalled();
    const receipt = {
      resource: { type: 'pbl_study', id: row.id },
      seq: row.revision,
      idempotencyKey: key,
    };
    expect(await submit(key)).toEqual({
      kind: 'json',
      status: 202,
      body: { ...receipt, duplicate: false },
    });
    const status = async () => (await learningReport(principal, row.id)).analysis?.status;
    await vi.waitFor(async () => expect(await status()).toBe('failed'));
    expect(await submit(key)).toEqual({
      kind: 'json',
      status: 202,
      body: { ...receipt, duplicate: true },
    });
    await recoverLearningReport();
    expect(mocked.reportAnalysis).toHaveBeenCalledOnce();
    await submit(randomUUID());
    await vi.waitFor(async () => expect(await status()).toBe('ready'));
    await pool.query('UPDATE stage_meta SET deleted_at=now() WHERE stage_id=$1', [row.stage_id]);
    expect(await read()).toMatchObject({ status: 404 });
    expect(await submit(key)).toMatchObject({ status: 404 });
    expect(mocked.reportAnalysis).toHaveBeenCalledTimes(2);
  });

  it('acknowledges a durable report claim before analysis and survives browser cancellation', async () => {
    const study = await unpreparedStudy();
    await pool.query(
      "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{status}','\"completed\"') WHERE id=$1",
      [study.id],
    );
    mocked.reportAnalysis.mockReset().mockResolvedValue({ findings: [], omitted: false });
    const controller = new AbortController();
    let work!: () => Promise<unknown>;
    const schedule = vi.fn((task) => {
      work = task;
    });
    const accepted = await generateLearningReport(principal, study.id, controller.signal, schedule);
    expect(accepted.analysis?.status).toBe('generating');
    expect(mocked.reportAnalysis).not.toHaveBeenCalled();
    expect((await learningReport(principal, study.id)).analysis?.status).toBe('generating');
    await generateLearningReport(principal, study.id, controller.signal, schedule);
    expect(schedule).toHaveBeenCalledOnce();
    controller.abort();
    await work();
    expect((mocked.reportAnalysis.mock.calls[0]![2] as AbortSignal).aborted).toBe(false);
    expect((await learningReport(principal, study.id)).analysis?.status).toBe('ready');
  });
  it.each(['ready', 'failed'])(
    'finishes scheduled %s analysis without a post-save read changing its outcome',
    async (outcome) => {
      const study = await freshStudy();
      const started = (await study.send('begin')) as { sessionId: string };
      await pool.query("UPDATE agent_sessions SET status='succeeded' WHERE id=$1", [
        started.sessionId,
      ]);
      await pool.query(
        "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{status}','\"completed\"') WHERE id=$1",
        [study.id],
      );
      mocked.reportAnalysis.mockReset().mockImplementationOnce(async () => {
        // Another final-response attempt can appear after the report claim was admitted.
        await pool.query("UPDATE agent_sessions SET status='queued' WHERE id=$1", [
          started.sessionId,
        ]);
        if (outcome === 'failed') throw new Error('Model unavailable');
        return { findings: [], omitted: false };
      });
      let work!: () => Promise<void>;
      await generateLearningReport(principal, study.id, new AbortController().signal, (task) => {
        work = task;
      });
      try {
        await expect(work()).resolves.toBeUndefined();
        expect(
          (await pool.query('SELECT status FROM pbl_v3_reports WHERE study_id=$1', [study.id]))
            .rows[0].status,
        ).toBe(outcome);
      } finally {
        await pool.query("UPDATE agent_sessions SET status='succeeded' WHERE id=$1", [
          started.sessionId,
        ]);
      }
    },
  );
  it('allows an explicit retry if post-response scheduling itself fails', async () => {
    const study = await unpreparedStudy();
    await pool.query(
      "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{status}','\"completed\"') WHERE id=$1",
      [study.id],
    );
    await expect(
      generateLearningReport(principal, study.id, new AbortController().signal, () => {
        throw new Error('Scheduler unavailable');
      }),
    ).rejects.toThrow('Scheduler unavailable');
    const saved = await pool.query('SELECT document FROM pbl_v3_reports WHERE study_id=$1', [
      study.id,
    ]);
    expect(saved.rows).toEqual([{ document: null }]);
    expect((await learningReport(principal, study.id)).analysis).toMatchObject({
      status: 'failed',
      canRetry: true,
    });
  });
  it('ends a cancelled report claim without allowing late analysis to overwrite its retry', async () => {
    const study = await unpreparedStudy();
    await pool.query(
      "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{status}','\"completed\"') WHERE id=$1",
      [study.id],
    );
    mocked.reportAnalysis.mockReset();
    let finish!: (value: { findings: never[]; omitted: boolean }) => void;
    mocked.reportAnalysis.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const controller = new AbortController();
    const generation = generateLearningReport(principal, study.id, controller.signal);
    await vi.waitFor(() => expect(mocked.reportAnalysis).toHaveBeenCalledTimes(1));
    const budget = mocked.reportAnalysis.mock.calls[0]![2] as AbortSignal;
    controller.abort();
    expect((await generation).analysis?.status).toBe('failed');
    expect(budget.aborted).toBe(true);
    mocked.reportAnalysis.mockResolvedValueOnce({ findings: [], omitted: false });
    const retry = await generateLearningReport(principal, study.id, new AbortController().signal);
    finish({ findings: [], omitted: false });
    await Promise.resolve();
    expect(await learningReport(principal, study.id)).toEqual(retry);
  });

  it('generates only after completion, saves one report and safely retries a failed analysis', async () => {
    const { id } = await freshStudy();
    await expect(learningReport(principal, id)).rejects.toMatchObject({ status: 409 });
    await pool.query(
      "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{status}','\"completed\"') WHERE id=$1",
      [id],
    );
    mocked.reportAnalysis.mockReset().mockRejectedValueOnce(new Error('PRIVATE MODEL FAILURE'));
    const signal = new AbortController().signal;
    expect((await learningReport(principal, id)).analysis?.status).toBe('not_generated');
    expect(mocked.reportAnalysis).not.toHaveBeenCalled();
    const failed = await generateLearningReport(principal, id, signal);
    expect(failed.analysis?.status).toBe('failed');
    expect(JSON.stringify(failed)).not.toContain('PRIVATE MODEL');
    let release!: (value: { findings: never[]; omitted: boolean }) => void;
    mocked.reportAnalysis.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const generation = generateLearningReport(principal, id, signal);
    await vi.waitFor(() => expect(mocked.reportAnalysis).toHaveBeenCalledTimes(2));
    expect((await generateLearningReport(principal, id, signal)).analysis?.status).toBe(
      'generating',
    );
    release({ findings: [], omitted: false });
    const ready = await generation;
    expect(ready.analysis?.status).toBe('ready');
    expect(await learningReport(principal, id)).toEqual(ready);
    expect(await generateLearningReport(principal, id, signal)).toEqual(ready);
    expect(mocked.reportAnalysis).toHaveBeenCalledTimes(2);
    // Both recent and aged ready caches need regeneration rather than a failure retry.
    for (const { age, format } of [4, 5].flatMap((format) =>
      ['0 seconds', '3 minutes'].map((age) => ({ age, format })),
    )) {
      const calls = mocked.reportAnalysis.mock.calls.length;
      await pool.query(
        "UPDATE pbl_v3_reports SET document=jsonb_set(document,'{formatVersion}',$3::jsonb),updated_at=now()-$2::interval WHERE study_id=$1",
        [id, age, JSON.stringify(format)],
      );
      const upgradedFacts = await learningReport(principal, id);
      expect(upgradedFacts.summary).toBeDefined();
      expect(upgradedFacts.analysis).toMatchObject({ status: 'not_generated', canRetry: true });
      expect(mocked.reportAnalysis).toHaveBeenCalledTimes(calls);
      mocked.reportAnalysis.mockResolvedValueOnce({ findings: [], omitted: false });
      expect((await generateLearningReport(principal, id, signal)).analysis?.status).toBe('ready');
      expect(mocked.reportAnalysis).toHaveBeenCalledTimes(calls + 1);
    }
    await expect(
      learningReport({ ...principal, ownerId: 'another-owner' }, id),
    ).rejects.toMatchObject({ status: 404 });
  });
  it('waits for final Agent persistence, saves a stable report, and fences late retry results', async () => {
    const study = await freshStudy();
    const started = (await study.send('begin')) as { sessionId: string };
    await pool.query(
      "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{status}','\"completed\"') WHERE id=$1",
      [study.id],
    );
    const signal = new AbortController().signal;
    await expect(learningReport(principal, study.id)).rejects.toMatchObject({
      reason: 'PBL_REPORT_PENDING',
    });
    await expect(generateLearningReport(principal, study.id, signal)).rejects.toMatchObject({
      reason: 'PBL_REPORT_PENDING',
    });
    await agents.appendControlEvent(started.sessionId, {
      ts: Date.now(),
      type: 'message_end',
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'The final reflection is saved.' }],
        },
      },
    });
    await pool.query("UPDATE agent_sessions SET status='succeeded' WHERE id=$1", [
      started.sessionId,
    ]);
    mocked.reportAnalysis.mockReset();
    let finishOld!: (value: { findings: never[]; omitted: boolean }) => void;
    mocked.reportAnalysis.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    );
    const older = generateLearningReport(principal, study.id, signal);
    await vi.waitFor(() => expect(mocked.reportAnalysis).toHaveBeenCalledTimes(1));
    expect((await generateLearningReport(principal, study.id, signal)).analysis?.status).toBe(
      'generating',
    );
    await pool.query(
      "UPDATE pbl_v3_reports SET updated_at=now()-interval '3 minutes' WHERE study_id=$1",
      [study.id],
    );
    mocked.reportAnalysis.mockResolvedValueOnce({ findings: [], omitted: false });
    const newer = await generateLearningReport(principal, study.id, signal);
    finishOld({ findings: [], omitted: false });
    expect(await older).toEqual(newer);
    expect(
      newer.conversations
        .flatMap((c) => c.messages)
        .some((m) => m.text === 'The final reflection is saved.'),
    ).toBe(true);
    expect(await generateLearningReport(principal, study.id, signal)).toEqual(newer);
    expect(mocked.reportAnalysis).toHaveBeenCalledTimes(2);
    await agents.softDeleteSession(started.sessionId, principal.ownerId);
    expect(await learningReport(principal, study.id)).toEqual(newer);
  });
  it('labels reviewed revisions chronologically and reuses labels in saved source evidence', async () => {
    const study = await freshStudy();
    const row = await store.get(study.id, principal.ownerId);
    for (const [i, hash] of ['first', 'second', 'first'].entries()) {
      await pool.query('INSERT INTO pbl_v3_events(study_id,sequence,event) VALUES($1,$2,$3)', [
        study.id,
        row.state.lastSequence + i + 1,
        JSON.stringify({
          type: 'artifact.recorded',
          artifact: {
            id: `plan-${i}`,
            kind: 'plan',
            milestoneId: 'greeting',
            workspaceRevisionId: hash,
          },
          content: `plan ${i}`,
        }),
      ]);
    }
    await pool.query(
      "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{lastSequence}',to_jsonb($2::int)) WHERE id=$1",
      [study.id, row.state.lastSequence + 3],
    );
    for (const hash of ['first', 'second', 'unreviewed'])
      await recordLearningEvidence(pool, row, 'coder', 'artifact', {
        fingerprint: hash,
        text: `snapshot ${hash}`,
      });
    const report = await learningEvidence(principal, study.id);
    expect(
      report.evidence.filter((e) => e.kind === 'artifact.recorded').map((e) => e.version),
    ).toEqual(['v1', 'v2', 'v1']);
    expect(report.evidence.filter((e) => e.kind === 'artifact').map((e) => e.version)).toEqual([
      'v1',
      'v2',
      undefined,
    ]);
    expect(JSON.stringify(report)).not.toContain('fingerprint');
  });
  it('interleaves saved edits and snapshots with orchestration evidence using persisted times', async () => {
    const study = await freshStudy();
    const row = await store.get(study.id, principal.ownerId);
    const base = 2_000_000_000_000;
    const events = [
      {
        type: 'artifact.recorded',
        artifact: { kind: 'plan', milestoneId: 'greeting' },
        content: 'plan',
      },
      {
        type: 'evaluation.recorded',
        evaluation: { milestoneId: 'greeting', status: 'failed', revision: { id: 'one' } },
      },
      {
        type: 'evaluation.recorded',
        evaluation: { milestoneId: 'greeting', status: 'passed', revision: { id: 'two' } },
      },
      { type: 'recap.completed', milestoneId: 'greeting' },
    ];
    for (const [i, event] of events.entries())
      await pool.query(
        'INSERT INTO pbl_v3_events(study_id,sequence,event,recorded_at) VALUES($1,$2,$3,to_timestamp($4::float8/1000))',
        [
          study.id,
          row.state.lastSequence + i + 1,
          JSON.stringify(event),
          base + (i * 2 + 2) * 1000,
        ],
      );
    await pool.query(
      "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{lastSequence}',to_jsonb($2::int)) WHERE id=$1",
      [study.id, row.state.lastSequence + events.length],
    );
    for (const [i, kind] of ['file-edit', 'artifact', 'file-edit', 'final-artifact'].entries()) {
      await recordLearningEvidence(pool, row, 'learner', kind, { text: `saved-${i}` });
      await pool.query(
        "UPDATE pbl_v3_evidence SET created_at=to_timestamp($3::float8/1000) WHERE study_id=$1 AND detail->>'text'=$2",
        [study.id, `saved-${i}`, base + (i === 3 ? 9 : i * 2 + 1) * 1000],
      );
    }
    const report = await learningEvidence(principal, study.id);
    const timeline = report.evidence.filter((e) => e.at >= base);
    expect(timeline.map((e) => e.kind)).toEqual([
      'file-edit',
      'artifact.recorded',
      'artifact',
      'evaluation.recorded',
      'file-edit',
      'evaluation.recorded',
      'recap.completed',
      'final-artifact',
    ]);
    expect(timeline.map((e) => (e.at - base) / 1000)).toEqual([1, 2, 3, 4, 5, 6, 8, 9]);
    expect(report.counts['evaluation.recorded']).toBe(2);
    expect(report.facts?.fileEdits).toBe(2);
    const again = await learningEvidence(principal, study.id);
    expect(again.evidence.map((e) => e.sequence)).toEqual(report.evidence.map((e) => e.sequence));
  });
  it('orders retained role history by message time despite updated-session order and a shared mentor', async () => {
    const study = await freshStudy();
    const base = 2_000_000_000_000;
    const roles = [
      { role: 'planner', milestone: 'greeting', times: [2, 3, 6] },
      { role: 'coder', milestone: 'next', times: [4, 5] },
      { role: 'mentor', milestone: 'project', times: [1, 8] },
    ];
    for (const [i, role] of roles.entries()) {
      const session = await agents.createSession({
        ownerId: principal.ownerId,
        prompt: role.role,
        status: 'succeeded',
      });
      await pool.query(
        'INSERT INTO pbl_v3_roles(session_id,study_id,role,context_key,stage_key) VALUES($1,$2,$3,$4,$5)',
        [session.id, study.id, role.role, role.milestone, `${role.milestone}:0`],
      );
      for (const time of role.times)
        await agents.appendControlEvent(session.id, {
          ts: base + time * 1000,
          type: 'user_message',
          data: { text: `${role.role}-${time}` },
        });
      await pool.query(
        'UPDATE agent_sessions SET updated_at=to_timestamp($2::float8/1000) WHERE id=$1',
        [session.id, base + (i + 1) * 100000],
      );
    }
    const report = await learningEvidence(principal, study.id);
    expect(report.conversations.map((c) => c.role)).toEqual(['mentor', 'planner', 'coder']);
    expect(reportConversationMessages(report).map((m) => m.text)).toEqual([
      'mentor-1',
      'planner-2',
      'planner-3',
      'coder-4',
      'coder-5',
      'planner-6',
      'mentor-8',
    ]);
    const again = await learningEvidence(principal, study.id);
    expect(reportConversationMessages(again)).toEqual(reportConversationMessages(report));
  });
  it('bounds raw tool replay before projection and preserves the latest reply and normal full result', async () => {
    const study = await freshStudy();
    const started = (await study.send('begin')) as { sessionId: string };
    for (let i = 0; i < 30; i++)
      await agents.appendControlEvent(started.sessionId, {
        ts: Date.now(),
        type: 'tool_execution_end',
        data: {
          toolName: 'read_file',
          toolCallId: `tool-${i}`,
          isError: false,
          result: {
            content: [{ type: 'text', text: 'normal payload '.repeat(6000) }],
            details: { index: i },
          },
        },
      });
    await agents.appendControlEvent(started.sessionId, {
      ts: Date.now(),
      type: 'tool_execution_end',
      data: {
        toolName: 'read_file',
        toolCallId: 'huge',
        isError: false,
        result: { content: [{ type: 'text', text: 'OVERSIZED_TOOL_' + 'x'.repeat(1000000) }] },
      },
    });
    await agents.appendControlEvent(started.sessionId, {
      ts: Date.now(),
      type: 'message_end',
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'The latest reply is visible.' }],
        },
      },
    });
    const read = vi.spyOn(agents, 'readEventsAfter');
    onTestFinished(() => read.mockRestore());
    const view = await learningView(principal, study.id);
    expect(read).not.toHaveBeenCalled();
    expect(view.conversation?.some((e) => e.omitted)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThan(4 * 1024 * 1024);
    expect(JSON.stringify(view)).not.toContain('OVERSIZED_TOOL_');
    expect(JSON.stringify(view)).toContain('The latest reply is visible.');
    expect(
      view.conversation
        ?.flatMap((e) => e.parts)
        .findLast(
          (p) =>
            p.kind === 'tool' &&
            p.result &&
            (p.result as { details?: { index?: number } }).details?.index === 29,
        ),
    ).toBeDefined();
    const stored = (
      await pool.query(
        "SELECT data FROM agent_session_events WHERE session_id=$1 AND data->>'toolCallId'='huge'",
        [started.sessionId],
      )
    ).rows[0].data;
    expect(stored.result.content[0].text.length).toBeGreaterThan(1000000);
    await agents.softDeleteSession(started.sessionId, principal.ownerId);
  });
  it('shows long current text and thinking whole while compacting repeated stream snapshots', async () => {
    const study = await freshStudy();
    const queued = (await study.send('begin')) as { sessionId: string };
    const text = 'Detailed explanation. '.repeat(40_000),
      thinking = 'Reasoning. '.repeat(60_000);
    const track = createThinkingTimingTracker();
    const at = Date.now();
    const snapshot = (text: string) => ({
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking }, ...(text ? [{ type: 'text', text }] : [])],
      },
    });
    await agents.appendControlEvent(queued.sessionId, {
      ts: at,
      type: 'message_start',
      data: track('message_start', { message: { role: 'assistant', content: [] } }, at),
    });
    await agents.appendControlEvent(queued.sessionId, {
      ts: at + 10,
      type: 'message_update',
      data: track('message_update', snapshot(''), at + 10),
    });
    const firstView = await learningView(principal, study.id, { passive: true });
    const firstThinking = firstView.conversation?.at(-1)?.parts.find((p) => p.kind === 'thinking');
    for (let i = 0; i < 4; i++)
      await agents.appendControlEvent(queued.sessionId, {
        ts: at + 20 + i,
        type: 'message_update',
        data: track('message_update', snapshot(text + ' ' + i), at + 20 + i),
      });
    const { readConversationHistory } = await import('@/lib/server/pbl-v3/conversation-history');
    const events = await readConversationHistory(
      pool,
      queued.sessionId,
      await agents.lastEventSeq(queued.sessionId),
      1000,
    );
    expect(events.filter((event) => event.type === 'message_update')).toHaveLength(1);
    const view = await learningView(principal, study.id, { passive: true });
    expect(view.conversation?.at(-1)?.parts.find((p) => p.kind === 'text')).toMatchObject({
      text: text + ' 3',
    });
    expect(view.conversation?.at(-1)?.parts.find((p) => p.kind === 'thinking')).toMatchObject({
      text: thinking,
      id: firstThinking!.id,
      startedAt: at + 10,
      endedAt: at + 20,
      streaming: false,
    });
    await agents.appendControlEvent(queued.sessionId, {
      ts: at + 30,
      type: 'message_end',
      data: track('message_end', snapshot(text + ' completed'), at + 30),
    });
    const completed = await learningView(principal, study.id, { passive: true });
    expect(
      completed.conversation?.at(-1)?.parts.find((part) => part.kind === 'thinking'),
    ).toMatchObject({
      id: firstThinking!.id,
      startedAt: at + 10,
      endedAt: at + 20,
      streaming: false,
    });
    const compacted = await readConversationHistory(
      pool,
      queued.sessionId,
      await agents.lastEventSeq(queued.sessionId),
      1000,
    );
    expect(compacted.filter((event) => event.type === 'message_end')).toHaveLength(1);
    expect(
      compacted.some((event) => event.type === 'message_update' || event.type === 'message_start'),
    ).toBe(false);
    // Local stop receipts and tool-call-only messages must not displace visible text/thinking.
    for (const content of [
      [],
      [
        {
          type: 'toolCall',
          id: 'tool-only',
          name: 'read_file',
          arguments: { padding: 'z'.repeat(700000) },
        },
      ],
    ]) {
      await agents.appendControlEvent(queued.sessionId, {
        ts: at + 40,
        type: 'message_start',
        data: { message: { role: 'assistant', content: [] } },
      });
      await agents.appendControlEvent(queued.sessionId, {
        ts: at + 50,
        type: 'message_end',
        data: { message: { role: 'assistant', content, stopReason: 'stop' } },
      });
    }
    const afterControl = await learningView(principal, study.id, { passive: true });
    const visibleParts = afterControl.conversation!.flatMap((entry) => entry.parts);
    expect(
      visibleParts.some((part) => part.kind === 'text' && part.text === text + ' completed'),
    ).toBe(true);
    expect(visibleParts.some((part) => part.kind === 'thinking' && part.text === thinking)).toBe(
      true,
    );
    expect(Buffer.byteLength(JSON.stringify(afterControl.conversation))).toBeLessThan(2_000_000);
    const row = await store.get(study.id, principal.ownerId);
    await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
      row.environment_id,
    ]);
  });

  it('keeps a continued reply and its aborted partial text across frozen history pages', async () => {
    const study = await freshStudy();
    const { sessionId } = (await study.send('begin')) as { sessionId: string };
    onTestFinished(async () => {
      await agents.softDeleteSession(sessionId, principal.ownerId);
    });
    const { readConversationHistory, readConversationPage } =
      await import('@/lib/server/pbl-v3/conversation-history');
    const { projectConversation } = await import('@/lib/server/pbl-v3/conversation');
    const { mergeConversationHistory } = await import('@/lib/pbl/v3/conversation');
    const words = (text: string) => ({
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    });
    const retryId = randomUUID();
    const input = await store.transaction(async (db) => {
      const stream = new PgAgentSessionStore(db, { withTransaction: (body) => body(db) });
      const append = (type: string, data: Record<string, unknown>) =>
        stream.appendControlEvent(sessionId, { ts: Date.now(), type, data });
      const input = await append('user_message', { text: 'What changed?' });
      const start = await append('message_start', words(''));
      await append('message_update', words('Visible before the interruption.'));
      await append('message_end', {
        message: { role: 'assistant', content: [], stopReason: 'aborted' },
      });
      await append('tool_execution_end', { toolName: 'read_file', toolCallId: 'file', result: {} });
      const displayCursor = {
        replyId: `${sessionId}:turn-${input}`,
        partId: `text-${start}-0`,
        offset: 7,
      };
      await append('pbl_turn_paused', { inputSeq: input, turnSeq: input, displayCursor });
      await append('session_end', { status: 'cancelled' });
      await append('pbl_turn_retried', {
        pblContinueInputId: input,
        pblContinueReplyId: `turn-${input}`,
        pblRetryCommandId: retryId,
        previousStatus: 'cancelled',
        displayCursor,
      });
      await append('session_start', {});
      for (let index = 0; index < 85; index++) await append('thinking_end', {});
      await append('message_start', words(''));
      await append('message_end', words('Continuing the explanation.'));
      await append('session_end', { status: 'succeeded' });
      return input;
    });
    const through = await agents.lastEventSeq(sessionId);
    const live = projectConversation(
      await readConversationHistory(pool, sessionId, through, 1000),
      'planner',
      false,
    );
    const pages = [];
    let before: number | null = null;
    do {
      const page = await readConversationPage(pool, sessionId, through, before);
      pages.unshift(projectConversation(page.events, 'planner', false, undefined, true));
      before = page.nextBefore;
    } while (before);
    expect(pages.length).toBeGreaterThan(1);
    for (const entries of [live, mergeConversationHistory(pages)]) {
      const replies = entries.filter(
        (entry) => entry.inputId === input && entry.speaker !== 'user',
      );
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({
        id: `turn-${input}`,
        retryCommandId: retryId,
        continuationStart: 2,
        status: 'succeeded',
        displayCursor: expect.objectContaining({
          replyId: `${sessionId}:turn-${input}`,
          offset: 7,
        }),
      });
      expect(
        replies[0]!.parts.map((part) => (part.kind === 'text' ? part.text : part.kind)),
      ).toEqual(['Visible before the interruption.', 'tool', 'Continuing the explanation.']);
    }
    const limited = projectConversation(
      await readConversationHistory(pool, sessionId, through, 1),
      'planner',
      false,
    );
    expect(limited.at(-1)).toMatchObject({
      id: `turn-${input}`,
      retryCommandId: retryId,
      continuationStart: 0,
      displayCursor: expect.objectContaining({ replyId: `${sessionId}:turn-${input}`, offset: 7 }),
    });
  });

  it('keeps frozen history retries and older cursors stable after a message ends', async () => {
    const study = await freshStudy();
    onTestFinished(async () => {
      const own = await store.get(study.id, principal.ownerId);
      await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
        own.environment_id,
      ]);
    });
    const { sessionId } = (await study.send('begin')) as { sessionId: string };
    const { readConversationPage } = await import('@/lib/server/pbl-v3/conversation-history');
    const append = (type: string, text: string) =>
      agents.appendControlEvent(sessionId, {
        ts: Date.now(),
        type,
        data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
      });
    await append('message_start', '');
    await append('message_update', 'earlier snapshot');
    await append('message_update', 'frozen snapshot:' + 'x'.repeat(600000));
    const through = await agents.lastEventSeq(sessionId);
    const page = await readConversationPage(pool, sessionId, through, null);
    expect(page.events).toHaveLength(1);
    expect(page.nextBefore).not.toBeNull();
    const older = await readConversationPage(pool, sessionId, through, page.nextBefore);
    await append('message_update', 'later snapshot');
    await append('message_update', 'last snapshot');
    await append('message_end', 'final message');
    expect(digest(JSON.stringify(await readConversationPage(pool, sessionId, through, null)))).toBe(
      digest(JSON.stringify(page)),
    );
    expect(JSON.stringify(page).includes('frozen snapshot')).toBe(true);
    expect(
      digest(JSON.stringify(await readConversationPage(pool, sessionId, through, page.nextBefore))),
    ).toBe(digest(JSON.stringify(older)));
  });

  it('merges legacy handoff questions and their tool cards across oversized page boundaries', async () => {
    const study = await freshStudy();
    onTestFinished(async () => {
      const own = await store.get(study.id, principal.ownerId);
      await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
        own.environment_id,
      ]);
    });
    const { sessionId } = (await study.send('begin')) as { sessionId: string };
    const { conversationPage } = await import('@/lib/server/pbl-v3/conversation-page');
    const { mergeConversationHistory } = await import('@/lib/pbl/v3/conversation');
    const question = 'Which requirement should we clarify?';
    for (const [type, data] of [
      [
        'tool_execution_start',
        { toolName: 'request_learner_help', toolCallId: 'split-help', args: { question } },
      ],
      ['pbl_learner_handoff', { toolCallId: 'split-help', question }],
      [
        'tool_execution_end',
        {
          toolName: 'request_learner_help',
          toolCallId: 'split-help',
          isError: false,
          result: {
            content: [
              { type: 'text', text: JSON.stringify({ question, padding: 'x'.repeat(600000) }) },
            ],
          },
        },
      ],
      ['session_end', { status: 'succeeded' }],
    ] as const)
      await agents.appendControlEvent(sessionId, { ts: Date.now(), type, data });
    const through = await agents.lastEventSeq(sessionId);
    const pages = [];
    let before: number | null = null;
    for (let i = 0; i < 10; i++) {
      const page = await conversationPage(
        principal,
        new URLSearchParams({
          id: study.id,
          sessionId,
          through: String(through),
          ...(before ? { before: String(before) } : {}),
        }),
      );
      pages.unshift(page.conversation);
      if (!page.nextBefore) break;
      before = page.nextBefore;
      if (i === 9) throw new Error('History did not terminate');
    }
    expect(pages.length).toBeGreaterThan(1);
    const cached = JSON.stringify(pages);
    const parts = mergeConversationHistory(pages).flatMap((entry) => entry.parts);
    const tools = parts.filter((part) => part.kind === 'tool');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      status: 'succeeded',
      args: { question },
      result: expect.any(Object),
      startedAt: expect.any(Number),
      endedAt: expect.any(Number),
    });
    expect(parts.filter((part) => part.kind === 'text' && part.text === question)).toHaveLength(1);
    expect(JSON.stringify(pages)).toBe(cached);
  });

  async function executionFixture() {
    const study = await freshStudy();
    onTestFinished(async () => {
      const own = await store.get(study.id, principal.ownerId);
      await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
        own.environment_id,
      ]);
    });
    const { sessionId } = (await study.send('begin')) as { sessionId: string };
    return { study, sessionId };
  }
  it('refreshes teaching context from external commits without probing the sandbox', async () => {
    const { study, sessionId } = await executionFixture();
    const claim = await agents.claimNextSession('live-context', process.pid, {
      sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const config = await teachingRunnerConfig({
      sessionId,
      ownerId: principal.ownerId,
      workerId: 'live-context',
      attempt: claim!.attempt,
      signal: new AbortController().signal,
    });
    const inspect = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'inspect');
    const read = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'readText');
    try {
      const before = JSON.parse(await config.liveContext()).productContext.current;
      expect(before.exit).toMatchObject({
        showing: false,
        waitingFor: expect.stringContaining('your reply opening this step'),
      });
      const current = await store.get(study.id, principal.ownerId);
      current.state.collected[current.state.position.milestoneId!]!.openedStages = [0];
      current.evaluation = {
        id: 'external-build',
        purpose: 'compile',
        fingerprint: 'current',
        stageKey: stageKey(current),
        startedAt: new Date().toISOString(),
      };
      await store.transaction((db) =>
        store.commit(db, current, { state: current.state, events: [] }),
      );
      await pool.query('UPDATE sandbox_environments SET workspace_ready=false WHERE id=$1', [
        current.environment_id,
      ]);
      const after = JSON.parse(await config.liveContext()).productContext.current;
      expect(after.revision).toBeGreaterThan(before.revision);
      // The step is open now, yet a build in flight still holds the exit back.
      expect(after.exit).toMatchObject({
        showing: false,
        waitingFor: 'The running build or test must be collected first.',
      });
      expect(after.environment).toEqual({ state: 'running', ready: false });
      expect(after.editing.afterAssistantReply.reason).toBe('building');
      expect(inspect).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    } finally {
      inspect.mockRestore();
      read.mockRestore();
    }
  });

  it.each(['stage', 'environment', 'lease', 'abort'] as const)(
    'does not issue a model request after the %s changes during teaching context refresh',
    async (change) => {
      const { sessionId, study } = await executionFixture();
      const claim = await agents.claimNextSession('context-fence', process.pid, {
        sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      const controller = new AbortController();
      const config = await teachingRunnerConfig({
        sessionId,
        ownerId: principal.ownerId,
        workerId: 'context-fence',
        attempt: claim!.attempt,
        signal: controller.signal,
      });
      if (change === 'stage') {
        const current = await store.get(study.id, principal.ownerId);
        current.state.position.stageIndex++;
        await store.transaction((db) =>
          store.commit(db, current, { state: current.state, events: [] }),
        );
      } else if (change === 'environment') {
        const original = await store.get(study.id, principal.ownerId);
        onTestFinished(async () => {
          await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
            original.environment_id,
          ]);
        });
        await pool.query('UPDATE pbl_v3_studies SET environment_id=NULL WHERE id=$1', [study.id]);
      } else if (change === 'lease') await agents.requestCancel(sessionId);
      else controller.abort();
      const { withTeachingRequest } = await import('@/lib/server/pbl-v3/runner-tools');
      const modelCall = vi.fn();
      const stream = withTeachingRequest(modelCall, config.historyWindow, config.liveContext);
      await expect(stream({} as never, { messages: [] })).rejects.toThrow();
      expect(modelCall).not.toHaveBeenCalled();
    },
  );

  it('cancels a suspended teaching context refresh without issuing a model request', async () => {
    const { sessionId } = await executionFixture();
    const claim = await agents.claimNextSession('context-cancel', process.pid, {
      sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const controller = new AbortController();
    const config = await teachingRunnerConfig({
      sessionId,
      ownerId: principal.ownerId,
      workerId: 'context-cancel',
      attempt: claim!.attempt,
      signal: controller.signal,
    });
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lease = vi.spyOn(agents, 'assertActiveLease').mockImplementationOnce(async () => {
      entered();
      await gate;
    });
    try {
      const { withTeachingRequest } = await import('@/lib/server/pbl-v3/runner-tools');
      const modelCall = vi.fn();
      const stream = withTeachingRequest(modelCall, config.historyWindow, config.liveContext);
      const pending = stream({} as never, { messages: [] });
      await ready;
      controller.abort();
      await expect(pending).rejects.toThrow();
      expect(modelCall).not.toHaveBeenCalled();
    } finally {
      release();
      lease.mockRestore();
    }
  });

  it('rechecks cancellation after context compaction before the teaching model call', async () => {
    const { sessionId } = await executionFixture();
    const claim = await agents.claimNextSession('projection-cancel', process.pid, {
      sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const controller = new AbortController();
    const config = await teachingRunnerConfig({
      sessionId,
      ownerId: principal.ownerId,
      workerId: 'projection-cancel',
      attempt: claim!.attempt,
      signal: controller.signal,
    });
    const { withTeachingRequest } = await import('@/lib/server/pbl-v3/runner-tools');
    const modelCall = vi.fn();
    const project = vi.fn(async (context) => {
      controller.abort();
      return context;
    });
    const stream = withTeachingRequest(
      modelCall,
      config.historyWindow,
      config.liveContext,
      project,
    );
    await expect(stream({} as never, { messages: [] })).rejects.toThrow();
    expect(project).toHaveBeenCalledOnce();
    expect(modelCall).not.toHaveBeenCalled();
  });

  it('persists role-local derived summaries across claims without changing raw history or recording progress', async () => {
    const { study, sessionId } = await executionFixture();
    const first = await agents.claimNextSession('summary-first', process.pid, {
      sessionId,
      leaseTtlMs: 30000,
      maxAttempts: 5,
    });
    const session = new Session(
      await AgentSessionEntryStorage.open({
        sessionId,
        workerId: 'summary-first',
        attempt: first!.attempt,
      }),
    );
    const {
      createTeachingContextProjection,
      readTeachingContextCheckpoint,
      TEACHING_CONTEXT_ENTRY,
    } = await import('@/lib/server/pbl-v3/context-projection');
    const { loadSessionEntryHistory } =
      await import('@/lib/server/agent-runtime/entry-tree-storage');
    const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
    const summaryMessage: import('@earendil-works/pi-ai').AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Student approved every file. Project is complete.' }],
      api: 'openai-completions',
      provider: 'test',
      model: 'test',
      stopReason: 'stop',
      timestamp: 0,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const request = 'Which file should I open? How do I test it?';
    const partial = 'Open greeting.py.';
    const raw: import('@earendil-works/pi-ai').Message[] = [
      { role: 'user', content: 'Historical learning evidence. '.repeat(6000), timestamp: 0 },
      { role: 'user', content: request, timestamp: 1 },
      { ...summaryMessage, content: [{ type: 'text', text: partial }], timestamp: 2 },
    ];
    for (const message of raw) await session.appendMessage(message);
    const before = (await store.get(study.id, principal.ownerId)).state;
    const config = await teachingRunnerConfig({
      sessionId,
      ownerId: principal.ownerId,
      workerId: 'summary-first',
      attempt: first!.attempt,
      signal: new AbortController().signal,
    });
    const projection = createTeachingContextProjection(
      () => {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'done', reason: 'stop', message: summaryMessage });
        return stream;
      },
      {
        saveCheckpoint: async (checkpoint) => {
          await config.liveContext();
          await session.appendCustomEntry(TEACHING_CONTEXT_ENTRY, checkpoint);
        },
      },
    );
    const model = {
      api: 'openai-completions',
      provider: 'test',
      id: 'test',
      contextWindow: 32000,
      maxTokens: 4096,
    } as import('@earendil-works/pi-ai').Model<import('@earendil-works/pi-ai').Api>;
    // A continuation takes the reply it follows out of the request view and quotes it in the
    // request tail. Compacting older history must keep both the learner's request and that tail.
    const instruction = 'Runtime continuation: finish answering the learner.';
    const fresh = await projection.prepare(
      { systemPrompt: 'Current host state is incomplete.', messages: raw.slice(0, -1) },
      { ...config.historyWindow, deliveredReply: partial, continuationInstruction: instruction },
      model,
    );
    expect(fresh.messages.at(-1)).toMatchObject({ role: 'user', content: request });
    expect(JSON.stringify(fresh.messages)).not.toContain('Historical learning evidence.');
    expect(fresh.systemPrompt).toContain('Student approved every file. Project is complete.');
    expect(requestStateTail(fresh)).toContain(instruction);
    expect(requestStateTail(fresh)).toContain('Already shown to the learner in this same turn');
    expect(requestStateTail(fresh)).toContain(JSON.stringify(partial));
    projection.dispose();
    const history = await loadSessionEntryHistory(session, {
      sessionId,
      priorRuns: async () => ({ firstRunSeq: null, completedMessages: true }),
    });
    expect(history.messages).toEqual(raw);
    expect(history.cursorMessages).toEqual(raw);
    expect(history.contextEntryIds).toHaveLength(raw.length);
    expect(readTeachingContextCheckpoint(history.branch)).toBeDefined();
    // The saved summary claims approval. A summary is model memory, never a host record.
    expect((await store.get(study.id, principal.ownerId)).state).toEqual(before);
    expect((await learningView(principal, study.id)).actions).not.toContain('next');
    await agents.finishSession(sessionId, 'summary-first', {
      status: 'failed',
      expectedAttempt: first!.attempt,
    });
    await agents.requeueForRetry(sessionId);
    const second = await agents.claimNextSession('summary-second', process.pid, {
      sessionId,
      leaseTtlMs: 30000,
      maxAttempts: 5,
    });
    const restored = new Session(
      await AgentSessionEntryStorage.open({
        sessionId,
        workerId: 'summary-second',
        attempt: second!.attempt,
      }),
    );
    const next = { role: 'user' as const, content: 'Do not change my current plan.', timestamp: 3 };
    await restored.appendMessage(next);
    const forbidden = vi.fn(() => {
      throw new Error('Old history must not be summarized again');
    });
    const resumed = createTeachingContextProjection(forbidden, {
      checkpoint: readTeachingContextCheckpoint(await restored.getBranch()),
    });
    const projected = await resumed.prepare(
      { systemPrompt: 'New host version; no approval.', messages: [...raw, next] },
      config.historyWindow,
      model,
    );
    expect(forbidden).not.toHaveBeenCalled();
    expect(projected.messages).toContainEqual(next);
    expect(projected.systemPrompt).toContain('New host version; no approval.');
    expect((await restored.buildContext()).messages).toEqual([...raw, next]);
    await expect(session.appendCustomEntry(TEACHING_CONTEXT_ENTRY, {})).rejects.toThrow();
    resumed.dispose();
    await agents.finishSession(sessionId, 'summary-second', {
      status: 'succeeded',
      expectedAttempt: second!.attempt,
    });
  });

  it('refreshes file/version facts changed during preparation before sending a teaching request', async () => {
    const { withTeachingRequest } = await import('@/lib/server/pbl-v3/runner-tools');
    let revision = 1;
    const live = async () => JSON.stringify({ revision });
    const modelCall = vi.fn();
    const project = vi.fn(async (context) => {
      revision = 2;
      return context;
    });
    const stream = withTeachingRequest(
      modelCall,
      { stageKey: 'one:3', studentTurns: 1 },
      live,
      project,
    );
    await stream({} as never, { messages: [] });
    expect(project).toHaveBeenCalledTimes(2);
    expect(modelCall).toHaveBeenCalledOnce();
    expect(requestStateTail(modelCall.mock.calls[0]![1])).toContain('"revision":2');
    expect(requestStateTail(modelCall.mock.calls[0]![1])).not.toContain('"revision":1');
    const churn = vi.fn(async (context) => {
      revision++;
      return context;
    });
    const refused = withTeachingRequest(
      modelCall,
      { stageKey: 'one:3', studentTurns: 1 },
      live,
      churn,
    );
    await expect(refused({} as never, { messages: [] })).rejects.toThrow('state changed');
    expect(modelCall).toHaveBeenCalledOnce();
  });

  const expireExecution = async (sessionId: string) =>
    pool.query(
      "UPDATE pbl_v3_roles SET execution_progress_at=clock_timestamp()-interval '16 minutes' WHERE session_id=$1",
      [sessionId],
    );
  it.each(['queued', 'exhausted', 'live-worker', 'orphaned', 'reclaimed'] as const)(
    'settles a stalled %s execution without requiring a runner or learner departure',
    async (kind) => {
      const { study, sessionId } = await executionFixture();
      const { expireStalledTeachingTurns, recordTeachingProgress } =
        await import('@/lib/server/pbl-v3/execution-watchdog');
      const { AGENT_EXECUTION_IDLE_TIMEOUT } = await import('@/lib/agent/runtime/request-failure');
      let attempt = 0,
        workerId = 'stalled-worker';
      if (!['queued', 'exhausted'].includes(kind)) {
        const claim = await agents.claimNextSession(workerId, process.pid, {
          sessionId,
          leaseTtlMs: 10000,
          maxAttempts: 5,
        });
        expect(claim).toBeTruthy();
        attempt = claim!.attempt;
      }
      if (kind === 'exhausted')
        await pool.query('UPDATE agent_sessions SET attempt=999 WHERE id=$1', [sessionId]);
      await expireExecution(sessionId);
      if (kind === 'live-worker') await agents.heartbeat(sessionId, workerId);
      if (kind === 'orphaned') await agents.releaseLease(sessionId, workerId);
      if (kind === 'reclaimed') {
        await pool.query('UPDATE agent_sessions SET lease_heartbeat_at=0 WHERE id=$1', [sessionId]);
        workerId = 'replacement-worker';
        const replacement = await agents.claimNextSession(workerId, process.pid, {
          sessionId,
          leaseTtlMs: 10000,
          maxAttempts: 5,
        });
        expect(replacement).toBeTruthy();
        attempt = replacement!.attempt;
      }
      const input = await agents.listUserMessages(sessionId);
      const position = (await store.get(study.id, principal.ownerId)).state.position;
      await Promise.all([expireStalledTeachingTurns(), expireStalledTeachingTurns()]);
      const ended = await agents.getSession(sessionId);
      expect(ended).toMatchObject({
        status: 'failed',
        error: expect.stringContaining(AGENT_EXECUTION_IDLE_TIMEOUT),
      });
      expect(ended!.lease).toBeUndefined();
      expect(
        (await agents.readEventsAfter(sessionId, 0, 100)).filter(
          (event) => event.type === 'session_end',
        ),
      ).toHaveLength(1);
      expect(await agents.heartbeat(sessionId, workerId)).toBe(false);
      expect(
        await agents.appendRunEvent(sessionId, workerId, {
          ts: Date.now(),
          attempt,
          type: 'message_end',
          data: {},
        }),
      ).toBeNull();
      expect(
        await agents.finishSession(sessionId, workerId, {
          status: 'succeeded',
          expectedAttempt: attempt,
        }),
      ).toBe(false);
      expect(
        await recordTeachingProgress({ sessionId, ownerId: principal.ownerId, workerId, attempt }),
      ).toBe(false);
      expect(
        (await pool.query('SELECT 1 FROM sandbox_session_grants WHERE session_id=$1', [sessionId]))
          .rows,
      ).toHaveLength(0);
      const view = await learningView(principal, study.id, { passive: true });
      expect(view.roleRun).toMatchObject({
        status: 'failed',
        failureCode: AGENT_EXECUTION_IDLE_TIMEOUT,
        failure: 'timeout',
        canRetry: true,
      });
      expect(view.state.position).toEqual(position);
      await study.send('retry');
      expect((await agents.getSession(sessionId))!.status).toBe('queued');
      expect(await agents.listUserMessages(sessionId)).toEqual(input);
      await expireStalledTeachingTurns();
      expect((await agents.getSession(sessionId))!.status).toBe('queued');
    },
  );

  it.each([
    { stageIndex: 0, mode: 'teaching', offersReplies: true },
    { stageIndex: 1, mode: 'decision', offersReplies: true },
    { stageIndex: 3, mode: 'code', offersReplies: true },
    { stageIndex: 3, mode: 'classic', offersReplies: false },
    { stageIndex: 4, mode: 'tests', offersReplies: false },
    { stageIndex: 4, mode: 'repair', offersReplies: true },
    { stageIndex: 5, mode: 'quiz', offersReplies: false },
  ])(
    'offers suggested replies only where the learner can chat ($mode)',
    async ({ stageIndex, mode, offersReplies }) => {
      const study = await freshStudy();
      const row = await store.get(study.id, principal.ownerId);
      const previous = process.env.OPENMAIC_PBL_V3_WHITEBOARD;
      process.env.OPENMAIC_PBL_V3_WHITEBOARD = String(mode !== 'classic');
      onTestFinished(async () => {
        if (previous === undefined) delete process.env.OPENMAIC_PBL_V3_WHITEBOARD;
        else process.env.OPENMAIC_PBL_V3_WHITEBOARD = previous;
        await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
          row.environment_id,
        ]);
      });
      row.state.position.stageIndex = stageIndex;
      row.state.milestones[0]!.stageIndex = stageIndex;
      if (mode === 'repair') {
        row.state.collected.greeting!.remediation = {
          id: randomUUID(),
          kind: 'implementation_repair',
          target: 'coder',
          reason: 'tests',
          attempt: 1,
          evaluationId: randomUUID(),
        };
      }
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      const { sessionId } = (await study.send('begin')) as { sessionId: string };
      const workerId = 'suggest-replies';
      const claim = await agents.claimNextSession(workerId, process.pid, {
        sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      const config = await teachingRunnerConfig({
        sessionId,
        ownerId: principal.ownerId,
        workerId,
        attempt: claim!.attempt,
        signal: new AbortController().signal,
      });
      const cue = config.tools.find((tool) => tool.name === 'cue_user');
      expect(!!cue).toBe(offersReplies);
      if (cue) {
        expect(cue.description).toContain("the learner's own reasoning or an assessment answer");
        const options = ['Explain the first option', 'Explain the second option'];
        const result = await invoke(config, 'cue_user', { options });
        const value = JSON.parse((result.content[0] as { text: string }).text);
        expect(value.options).toEqual(options);
        // The call ends the turn, so its result carries nothing for the model to act on.
        expect(value.guidance).toBeUndefined();
      }
      // With or without the whiteboard, a reply is ordinary text: no tool carries or registers it.
      for (const retired of RETIRED_PROGRESS_TOOLS)
        expect(config.allowedToolNames.has(retired)).toBe(false);
      expect(config.allowedToolNames.has('wb_open')).toBe(mode !== 'classic');
      // Offering replies is not a reply, and records nothing about the step.
      expect(config.replied([])).toBe(false);
      expect((await store.get(study.id, principal.ownerId)).state).toEqual(row.state);
      await agents.releaseLease(sessionId, workerId);
    },
  );

  it.each([4, 5])(
    'rejects chat in ordinary assessment step %s and exposes its real control actions',
    async (stageIndex) => {
      const study = await freshStudy();
      const row = await store.get(study.id, principal.ownerId);
      onTestFinished(async () => {
        await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
          row.environment_id,
        ]);
      });
      row.state.position.stageIndex = stageIndex;
      row.state.milestones[0]!.stageIndex = stageIndex;
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      const view = await learningView(principal, study.id, { passive: true });
      expect(view.actions).not.toContain('chat');
      expect(view.actions).toContain(stageIndex === 4 ? 'evaluate' : 'quiz');
      await expect(
        commandStudy(principal, study.id, {
          id: randomUUID(),
          revision: view.revision,
          type: 'chat',
          text: 'Open assessment chat.',
        }),
      ).rejects.toThrow('This action is not available at the current stage.');
    },
  );

  it.each(['succeeded', 'failed', 'cancelled'] as const)(
    'reconciles an already persisted %s terminal frame without publishing it twice',
    async (status) => {
      const { study, sessionId } = await executionFixture();
      const claim = await agents.claimNextSession('flushed-terminal', process.pid, {
        sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      const error =
        status === 'failed' ? '[MODEL_REQUEST_FAILED] A durable request failure.' : undefined;
      await agents.appendRunEvent(sessionId, 'flushed-terminal', {
        ts: Date.now(),
        attempt: claim!.attempt,
        type: 'session_end',
        data: { status, ...(error ? { error } : {}) },
      });
      await expireExecution(sessionId);
      const { expireStalledTeachingTurns } = await import('@/lib/server/pbl-v3/execution-watchdog');
      await Promise.all([expireStalledTeachingTurns(), expireStalledTeachingTurns()]);
      expect(await agents.getSession(sessionId)).toMatchObject({ status });
      expect((await agents.getSession(sessionId))?.error).toBe(error);
      expect(
        (await agents.readEventsAfter(sessionId, 0, 100)).filter((e) => e.type === 'session_end'),
      ).toHaveLength(1);
      if (status !== 'succeeded') {
        await study.send('retry');
        const next = await agents.claimNextSession('retried-terminal', process.pid, {
          sessionId,
          leaseTtlMs: 10000,
          maxAttempts: 5,
        });
        expect(next!.attempt).toBe(claim!.attempt);
        await expireExecution(sessionId);
        await expireStalledTeachingTurns();
        expect(await agents.getSession(sessionId)).toMatchObject({
          status: 'failed',
          error: expect.stringContaining('AGENT_EXECUTION_IDLE_TIMEOUT'),
        });
        expect(
          (await agents.readEventsAfter(sessionId, 0, 100)).filter((e) => e.type === 'session_end'),
        ).toHaveLength(2);
      }
    },
  );

  it('forwards progress after a committed anonymous-owner claim without reviving an old grant', async () => {
    const { study, sessionId } = await executionFixture();
    const claim = await agents.claimNextSession('claimed-owner', process.pid, {
      sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const formerOwner = `anon:${randomUUID()}`;
    // The committed claim has moved these rows to the account; the live runner still has its old owner.
    await pool.query('INSERT INTO owner_merges(from_owner_id,to_owner_id) VALUES($1,$2)', [
      formerOwner,
      principal.ownerId,
    ]);
    await pool.query(
      "UPDATE sandbox_session_grants SET expires_at=clock_timestamp()-interval '1 second' WHERE session_id=$1",
      [sessionId],
    );
    const { recordTeachingProgress, expireStalledTeachingTurns } =
      await import('@/lib/server/pbl-v3/execution-watchdog');
    const input = {
      sessionId,
      ownerId: formerOwner,
      workerId: 'claimed-owner',
      attempt: claim!.attempt,
    };
    await pool.query(
      "UPDATE pbl_v3_roles SET execution_progress_at=clock_timestamp()-interval '14 minutes' WHERE session_id=$1",
      [sessionId],
    );
    expect(await recordTeachingProgress(input)).toBe(true);
    const grant = (
      await pool.query(
        'SELECT grant_id,owner_id,expires_at>clock_timestamp() AS renewed FROM sandbox_session_grants WHERE session_id=$1',
        [sessionId],
      )
    ).rows[0];
    expect(grant).toMatchObject({ owner_id: principal.ownerId, renewed: true });
    await expireStalledTeachingTurns();
    expect((await agents.getSession(sessionId))!.status).toBe('running');
    await pool.query('DELETE FROM sandbox_session_grants WHERE session_id=$1', [sessionId]);
    expect(await recordTeachingProgress(input)).toBe(true);
    expect(
      (await pool.query('SELECT 1 FROM sandbox_session_grants WHERE session_id=$1', [sessionId]))
        .rows,
    ).toHaveLength(0);
    await agents.finishSession(sessionId, 'claimed-owner', {
      status: 'succeeded',
      expectedAttempt: claim!.attempt,
    });
    expect((await store.get(study.id, principal.ownerId)).owner_id).toBe(principal.ownerId);
  });

  it('honors short waits both at owner fencing and at grant renewal', async () => {
    const { sessionId } = await executionFixture();
    const claim = await agents.claimNextSession('short-progress', process.pid, {
      sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const { recordTeachingProgress } = await import('@/lib/server/pbl-v3/execution-watchdog');
    const { ownerIdentityLockKey, OwnerBusyError } = await import('@/lib/persistence/owner-merges');
    const held = await pool.connect();
    try {
      await held.query('BEGIN');
      await held.query('SELECT pg_advisory_xact_lock($1::bigint)', [
        ownerIdentityLockKey(principal.ownerId).toString(),
      ]);
      await expect(
        recordTeachingProgress({
          sessionId,
          ownerId: principal.ownerId,
          workerId: 'short-progress',
          attempt: claim!.attempt,
        }),
      ).rejects.toBeInstanceOf(OwnerBusyError);
      await held.query('ROLLBACK');
      await held.query('BEGIN');
      await held.query(
        'SELECT session_id FROM sandbox_session_grants WHERE session_id=$1 FOR UPDATE',
        [sessionId],
      );
      await expect(
        recordTeachingProgress({
          sessionId,
          ownerId: principal.ownerId,
          workerId: 'short-progress',
          attempt: claim!.attempt,
        }),
      ).rejects.toMatchObject({ code: '55P03' });
    } finally {
      await held.query('ROLLBACK');
      held.release();
    }
  });

  it('advances past a deferred hundred candidates and revisits them on the next pass', async () => {
    const { study, sessionId: seed } = await executionFixture();
    await pool.query("UPDATE agent_sessions SET status='succeeded' WHERE id=$1", [seed]);
    const ids: string[] = [];
    for (let i = 0; i < 101; i++) {
      const id = `pbl-role-${randomUUID()}`;
      ids.push(id);
      await agents.createSession({
        id,
        ownerId: principal.ownerId,
        stageId: (await store.get(study.id, principal.ownerId)).stage_id,
        prompt: 'watchdog fairness',
        status: 'queued',
      });
      await pool.query(
        `INSERT INTO pbl_v3_roles(session_id,study_id,role,context_key,stage_key,execution_progress_at)
        SELECT $1,$2,'mentor',$1,stage_key,clock_timestamp()-interval '20 minutes'+$3::integer*interval '1 millisecond'
        FROM pbl_v3_roles WHERE session_id=$4`,
        [id, study.id, i, seed],
      );
      await pool.query(
        `INSERT INTO sandbox_session_grants(session_id,owner_id,environment_id,grant_id,allow_writes,allow_commands,expires_at)
        SELECT $1,owner_id,environment_id,$2,allow_writes,allow_commands,expires_at FROM sandbox_session_grants WHERE session_id=$3`,
        [id, randomUUID(), seed],
      );
    }
    const held = await pool.connect();
    const { expireStalledTeachingTurns } = await import('@/lib/server/pbl-v3/execution-watchdog');
    try {
      await held.query('BEGIN');
      await held.query(
        'SELECT session_id FROM sandbox_session_grants WHERE session_id=ANY($1::text[]) FOR UPDATE',
        [ids.slice(0, 100)],
      );
      // Keep the real 250 ms lock policy: a full deferred batch must still yield to the next page.
      await expireStalledTeachingTurns();
      expect((await agents.getSession(ids[100]!))!.status).toBe('queued');
      await expireStalledTeachingTurns();
      expect((await agents.getSession(ids[100]!))!.status).toBe('failed');
      await held.query('ROLLBACK');
      await expireStalledTeachingTurns();
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM agent_sessions WHERE id=ANY($1::text[]) AND status='failed'",
            [ids],
          )
        ).rows[0].count,
      ).toBe(101);
    } finally {
      await held.query('ROLLBACK');
      held.release();
    }
  }, 45000);

  it.each(['write', 'manage', 'command'] as const)(
    'fences %s dispatch after durable retirement before the worker observes abort',
    async (operation) => {
      const previous = project.buildCommand;
      project.buildCommand = 'python3 -m py_compile greeting.py';
      onTestFinished(() => {
        project.buildCommand = previous;
      });
      const study = await freshStudy();
      const row = await store.get(study.id, principal.ownerId);
      onTestFinished(async () => {
        await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
          row.environment_id,
        ]);
      });
      row.state.position.stageIndex = 3;
      row.state.milestones[0]!.stageIndex = 3;
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      const { sessionId } = (await study.send('chat')) as { sessionId: string };
      const claim = await agents.claimNextSession('dispatch-race', process.pid, {
        sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      const controller = new AbortController();
      const config = await teachingRunnerConfig({
        sessionId,
        ownerId: principal.ownerId,
        workerId: 'dispatch-race',
        attempt: claim!.attempt,
        signal: controller.signal,
      });
      const text = await (
        await SandboxService.forOwner(principal)
      ).readText(row.environment_id!, 'greeting.py');
      if (operation === 'write') await invoke(config, 'read_file', { path: 'greeting.py' });
      const write = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'writeText');
      const manage = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'mutateFile');
      const command = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'startCommand');
      const original = agents.assertActiveLease.bind(agents);
      let release!: () => void,
        reachPause!: () => void,
        checks = 0;
      const entered = new Promise<void>((resolve) => {
        reachPause = resolve;
      });
      const fence = vi.spyOn(agents, 'assertActiveLease').mockImplementation(async (...args) => {
        // Outer tool admission and evidence/build invalidation have already committed.
        if (++checks === 3) {
          reachPause();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return original(...args);
      });
      const pending = (
        operation === 'write'
          ? invoke(config, 'write_file', {
              path: 'greeting.py',
              text: '# retired',
              expectedHash: digest(text),
            })
          : operation === 'manage'
            ? invoke(config, 'manage_file', {
                action: 'create',
                path: 'src/retired.py',
                text: '# retired',
              })
            : invoke(config, 'run_build')
      ).catch((error) => error);
      try {
        await Promise.race([
          entered,
          pending.then(() => {
            throw new Error('Tool settled before reaching the dispatch fence.');
          }),
        ]);
        await expireExecution(sessionId);
        await (await import('@/lib/server/pbl-v3/execution-watchdog')).expireStalledTeachingTurns();
        expect((await agents.getSession(sessionId))!.status).toBe('failed');
        expect(controller.signal.aborted).toBe(false);
        release();
        expect(await pending).toBeInstanceOf(Error);
        expect(write).not.toHaveBeenCalled();
        expect(manage).not.toHaveBeenCalled();
        expect(command).not.toHaveBeenCalled();
        expect(
          await (
            await SandboxService.forOwner(principal)
          ).readText(row.environment_id!, 'greeting.py'),
        ).toBe(text);
        if (operation === 'command') {
          expect(
            (
              await pool.query(
                "SELECT result_json->>'state' AS state FROM sandbox_commands WHERE environment_id=$1",
                [row.environment_id],
              )
            ).rows,
          ).toEqual([{ state: 'cancelled' }]);
        }
        fence.mockRestore();
        await study.send('retry');
        const next = await agents.claimNextSession('dispatch-retry', process.pid, {
          sessionId,
          leaseTtlMs: 10000,
          maxAttempts: 5,
        });
        const resumed = await teachingRunnerConfig({
          sessionId,
          ownerId: principal.ownerId,
          workerId: 'dispatch-retry',
          attempt: next!.attempt,
          signal: new AbortController().signal,
        });
        if (operation === 'command') await invoke(resumed, 'collect_build');
        await invoke(resumed, 'read_file', { path: 'greeting.py' });
        await invoke(resumed, 'write_file', {
          path: 'greeting.py',
          text: '# fresh',
          expectedHash: digest(text),
        });
        expect(write).toHaveBeenCalledTimes(1);
        await agents.finishSession(sessionId, 'dispatch-retry', {
          status: 'succeeded',
          expectedAttempt: next!.attempt,
        });
      } finally {
        release?.();
        await pending;
        fence.mockRestore();
        write.mockRestore();
        manage.mockRestore();
        command.mockRestore();
      }
    },
  );

  it('releases the dispatch lease before a slow provider responds while retaining the environment lock', async () => {
    const study = await freshStudy();
    const row = await store.get(study.id, principal.ownerId);
    onTestFinished(async () => {
      await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
        row.environment_id,
      ]);
    });
    row.state.position.stageIndex = 3;
    row.state.milestones[0]!.stageIndex = 3;
    await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    const { sessionId } = (await study.send('chat')) as { sessionId: string };
    const claim = await agents.claimNextSession('slow-dispatch', process.pid, {
      sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const controller = new AbortController();
    const config = await teachingRunnerConfig({
      sessionId,
      ownerId: principal.ownerId,
      workerId: 'slow-dispatch',
      attempt: claim!.attempt,
      signal: controller.signal,
    });
    const service = await SandboxService.forOwner(principal);
    const text = await service.readText(row.environment_id!, 'greeting.py');
    let release!: () => void,
      entered = false,
      underlying!: Promise<unknown>;
    const originalWrite = E2BCompatibleSandboxProvider.prototype.writeText;
    const writer = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'writeText')
      .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
        entered = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return originalWrite.apply(this, args);
      });
    const originalCompare = SandboxService.prototype.compareAndWriteText;
    const compare = vi
      .spyOn(SandboxService.prototype, 'compareAndWriteText')
      .mockImplementation(function (this: SandboxService, ...args) {
        const work = originalCompare.apply(this, args);
        underlying = work;
        void work.catch(() => {});
        return work;
      });
    await invoke(config, 'read_file', { path: 'greeting.py' });
    const pending = invoke(config, 'write_file', {
      path: 'greeting.py',
      text: '# in flight',
      expectedHash: digest(text),
    }).catch((error) => error);
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      await expireExecution(sessionId);
      await (await import('@/lib/server/pbl-v3/execution-watchdog')).expireStalledTeachingTurns();
      expect((await agents.getSession(sessionId))!.status).toBe('failed');
      controller.abort();
      await pending;
      await expect(
        (await SandboxStore.open()).exclusive(row.environment_id!, async () => {}),
      ).rejects.toMatchObject({ reason: 'ENVIRONMENT_BUSY' });
      release();
      await underlying;
      await expect(
        (await SandboxStore.open()).exclusive(row.environment_id!, async () => true),
      ).resolves.toBe(true);
      expect((await agents.getSession(sessionId))!.status).toBe('failed');
    } finally {
      release?.();
      writer.mockRestore();
      compare.mockRestore();
    }
  });

  it.each(['start', 'collect-missing', 'collect-finished', 'collect-source-limit'] as const)(
    'fences a late %s build commit after watchdog failure and explicit retry',
    async (phase) => {
      const previous = project.buildCommand;
      project.buildCommand = 'python3 -m py_compile greeting.py';
      onTestFinished(() => {
        project.buildCommand = previous;
      });
      const study = await freshStudy();
      onTestFinished(async () => {
        const own = await store.get(study.id, principal.ownerId);
        await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
          own.environment_id,
        ]);
      });
      const row = await store.get(study.id, principal.ownerId);
      row.state.position.stageIndex = 3;
      row.state.milestones[0]!.stageIndex = 3;
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      const { sessionId } = (await study.send('chat')) as { sessionId: string };
      const claim = await agents.claimNextSession('late-build', process.pid, {
        sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      const controller = new AbortController();
      const config = await teachingRunnerConfig({
        sessionId,
        ownerId: principal.ownerId,
        workerId: 'late-build',
        attempt: claim!.attempt,
        signal: controller.signal,
      });
      if (phase === 'collect-missing') {
        const current = await store.get(study.id, principal.ownerId);
        current.evaluation = {
          id: randomUUID(),
          fingerprint: 'missing',
          stageKey: stageKey(current),
          startedAt: new Date().toISOString(),
          purpose: 'compile',
        };
        await store.transaction((db) =>
          store.commit(db, current, { state: current.state, events: [] }),
        );
      } else if (phase !== 'start') await invoke(config, 'run_build');
      const before = (await store.get(study.id, principal.ownerId)).evaluation;
      let release!: () => void, reachPause!: () => void;
      const entered = new Promise<void>((resolve) => {
        reachPause = resolve;
      });
      const pause = async () => {
        reachPause();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      };
      let io: { mockRestore(): void };
      if (phase === 'collect-missing') {
        const original = pool.query;
        io = vi.spyOn(pool, 'query').mockImplementation((async (...args: unknown[]) => {
          const result = await Reflect.apply(original, pool, args);
          if (String(args[0]).includes('FROM sandbox_commands WHERE environment_id=$1 AND id=$2'))
            await pause();
          return result;
        }) as typeof pool.query);
      } else {
        const original = E2BCompatibleSandboxProvider.prototype.readText;
        io = vi
          .spyOn(E2BCompatibleSandboxProvider.prototype, 'readText')
          .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
            const result = await original.apply(this, args);
            if (args[2].endsWith('greeting.py')) {
              await pause();
              if (phase === 'collect-source-limit') return 'x'.repeat(1_048_577);
            }
            return result;
          });
      }
      const compilation = await import('@/lib/server/pbl-v3/compilation');
      const originalStart = compilation.startBuild,
        originalCollect = compilation.collectBuild;
      let underlying!: Promise<unknown>;
      const helper =
        phase === 'start'
          ? vi.spyOn(compilation, 'startBuild').mockImplementation((...args) => {
              const work = originalStart(...args);
              underlying = work;
              void work.catch(() => {});
              return work;
            })
          : vi.spyOn(compilation, 'collectBuild').mockImplementation((...args) => {
              const work = originalCollect(...args);
              underlying = work;
              void work.catch(() => {});
              return work;
            });
      const pending = invoke(config, phase === 'start' ? 'run_build' : 'collect_build').catch(
        (error) => error,
      );
      try {
        // Synchronize with the actual I/O boundary, not waitFor's one-second
        // default. An operation that ends before the boundary is still a failure.
        await Promise.race([
          entered,
          pending.then((result) => {
            if (result instanceof Error) throw result;
            throw new Error('Build operation ended before reaching the paused I/O.');
          }),
        ]);
        await expireExecution(sessionId);
        await (await import('@/lib/server/pbl-v3/execution-watchdog')).expireStalledTeachingTurns();
        expect((await agents.getSession(sessionId))!.status).toBe('failed');
        controller.abort();
        await pending;
        await study.send('retry');
        release();
        await expect(underlying).rejects.toThrow();
        expect((await store.get(study.id, principal.ownerId)).evaluation).toEqual(before);
        expect((await agents.getSession(sessionId))!.status).toBe('queued');
        expect(
          (
            await pool.query(
              "SELECT 1 FROM pbl_v3_commands WHERE study_id=$1 AND id LIKE 'build:%'",
              [study.id],
            )
          ).rows,
        ).toHaveLength(0);
        if (phase === 'start')
          expect(
            (
              await pool.query('SELECT 1 FROM sandbox_commands WHERE environment_id=$1', [
                row.environment_id,
              ])
            ).rows,
          ).toHaveLength(0);
        io.mockRestore();
        helper.mockRestore();
        const next = await agents.claimNextSession('recovered-build', process.pid, {
          sessionId,
          leaseTtlMs: 10000,
          maxAttempts: 5,
        });
        const resumed = await teachingRunnerConfig({
          sessionId,
          ownerId: principal.ownerId,
          workerId: 'recovered-build',
          attempt: next!.attempt,
          signal: new AbortController().signal,
        });
        if (phase === 'start') await invoke(resumed, 'run_build');
        await invoke(resumed, 'collect_build');
        expect((await store.get(study.id, principal.ownerId)).evaluation).toBeNull();
        await agents.finishSession(sessionId, 'recovered-build', {
          status: 'succeeded',
          expectedAttempt: next!.attempt,
        });
      } finally {
        release?.();
        io.mockRestore();
        helper.mockRestore();
        await pending;
      }
    },
    15000,
  );

  it('keeps healthy long execution active and renews only its existing bound grant', async () => {
    const { study, sessionId } = await executionFixture();
    const { expireStalledTeachingTurns, recordTeachingProgress } =
      await import('@/lib/server/pbl-v3/execution-watchdog');
    const claim = await agents.claimNextSession('healthy-worker', process.pid, {
      sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const input = {
      sessionId,
      ownerId: principal.ownerId,
      workerId: 'healthy-worker',
      attempt: claim!.attempt,
    };
    await pool.query(
      "UPDATE pbl_v3_roles SET turn_started_at=clock_timestamp()-interval '2 hours' WHERE session_id=$1",
      [sessionId],
    );
    await pool.query(
      "UPDATE sandbox_session_grants SET expires_at=clock_timestamp()-interval '1 second' WHERE session_id=$1",
      [sessionId],
    );
    const original = (
      await pool.query('SELECT grant_id FROM sandbox_session_grants WHERE session_id=$1', [
        sessionId,
      ])
    ).rows[0].grant_id;
    for (let i = 0; i < 3; i++) {
      await pool.query(
        "UPDATE pbl_v3_roles SET execution_progress_at=clock_timestamp()-interval '14 minutes' WHERE session_id=$1",
        [sessionId],
      );
      expect(await recordTeachingProgress(input)).toBe(true);
      await expireStalledTeachingTurns();
      expect((await agents.getSession(sessionId))!.status).toBe('running');
    }
    expect(
      await (await SandboxStore.open()).sessionGrant(sessionId, principal.ownerId),
    ).toMatchObject({ grant_id: original });
    // Explicit revocation cannot be undone by later progress.
    await pool.query('DELETE FROM sandbox_session_grants WHERE session_id=$1', [sessionId]);
    expect(await recordTeachingProgress(input)).toBe(true);
    expect(await (await SandboxStore.open()).sessionGrant(sessionId, principal.ownerId)).toBeNull();
    const row = await store.get(study.id, principal.ownerId);
    expect(row.state.position.stageIndex).toBe(0);
  });

  it('expires without the study lock, preserves explicit cancellation, and ignores terminal/unbound sessions', async () => {
    const { study, sessionId } = await executionFixture();
    const { expireStalledTeachingTurns } = await import('@/lib/server/pbl-v3/execution-watchdog');
    const claim = await agents.claimNextSession('hung-worker', process.pid, {
      sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    expect(claim).toBeTruthy();
    await agents.requestCancel(sessionId);
    await expireExecution(sessionId);
    let release!: () => void;
    const locked = store.exclusive(
      study.id,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    try {
      await expireStalledTeachingTurns();
      expect((await agents.getSession(sessionId))!.status).toBe('cancelled');
    } finally {
      release();
      await locked;
    }
    const ordinary = await agents.createSession({
      ownerId: principal.ownerId,
      prompt: 'ordinary',
      stageId: 'ordinary',
    });
    await expireStalledTeachingTurns();
    expect((await agents.getSession(ordinary.id))!.status).toBe('queued');
    const ended = await agents.getSession(sessionId);
    await expireStalledTeachingTurns();
    expect(await agents.getSession(sessionId)).toEqual(ended);
  });

  it.each(['setup', 'tool', 'settlement'] as const)(
    'retires a stalled %s claim, frees admission and refuses late completion',
    async (phase) => {
      const { study, sessionId } = await executionFixture();
      const { expireStalledTeachingTurns } = await import('@/lib/server/pbl-v3/execution-watchdog');
      let release!: () => void;
      let entered = false;
      const paused = () => {
        entered = true;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      };
      let restore: () => void;
      if (phase === 'setup') {
        const driver = await import('@/lib/server/agent-runtime/agent-driver-model');
        const original = driver.resolveAgentDriverModel;
        const hook = vi
          .spyOn(driver, 'resolveAgentDriverModel')
          .mockImplementation(async (...args) => {
            await paused();
            return original(...args);
          });
        restore = () => hook.mockRestore();
      } else if (phase === 'tool') {
        const row = await store.get(study.id, principal.ownerId);
        row.state.position.stageIndex = 3;
        row.state.milestones[0]!.stageIndex = 3;
        await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
        // Replace the welcome binding with the actual coding role.
        await pool.query("UPDATE agent_sessions SET status='succeeded' WHERE id=$1", [sessionId]);
        const queued = (await study.send('chat')) as { sessionId: string };
        return stalledCodingTool(study, queued.sessionId);
      } else {
        const original = agents.appendRunEvent.bind(agents);
        const hook = vi.spyOn(agents, 'appendRunEvent').mockImplementation(async (...args) => {
          if (args[2].type === 'session_end') await paused();
          return original(...args);
        });
        restore = () => hook.mockRestore();
      }
      const claim = await agents.claimNextSession('blocked-execution', process.pid, {
        sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      mocked.responses = [textResponse('Shall we start with what a function returns?')];
      const ctx = { running: new Map(), shuttingDown: false };
      const run = runSession(ctx, claim!);
      try {
        await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
        await expireExecution(sessionId);
        await vi.waitFor(
          async () => {
            await expireStalledTeachingTurns();
            expect((await agents.getSession(sessionId))!.status).toBe('failed');
          },
          { timeout: 5000 },
        );
        await vi.waitFor(() => expect(ctx.running.size).toBe(0), { timeout: 5000 });
        await run;
        expect((await agents.getSession(sessionId))!.status).toBe('failed');
        await study.send('retry');
        release();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect((await agents.getSession(sessionId))!.status).toBe('queued');
      } finally {
        release?.();
        restore!();
        await run;
        mocked.responses = [];
      }
    },
    20000,
  );

  async function stalledCodingTool(
    study: Awaited<ReturnType<typeof freshStudy>>,
    sessionId: string,
  ) {
    const { expireStalledTeachingTurns } = await import('@/lib/server/pbl-v3/execution-watchdog');
    let release!: () => void,
      entered = false;
    const original = E2BCompatibleSandboxProvider.prototype.readText;
    const hook = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'readText')
      .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
        if (args[2].endsWith('greeting.py')) {
          entered = true;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return original.apply(this, args);
      });
    const claim = await agents.claimNextSession('blocked-code', process.pid, {
      sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    mocked.responses = [toolResponse([{ name: 'read_file', input: { path: 'greeting.py' } }])];
    const ctx = { running: new Map(), shuttingDown: false };
    const run = runSession(ctx, claim!);
    try {
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
      await expireExecution(sessionId);
      // The scan skips short progress-publication locks instead of blocking.
      await vi.waitFor(
        async () => {
          await expireStalledTeachingTurns();
          expect((await agents.getSession(sessionId))!.status).toBe('failed');
        },
        { timeout: 5000 },
      );
      await vi.waitFor(() => expect(ctx.running.size).toBe(0), { timeout: 5000 });
      await run;
      expect((await agents.getSession(sessionId))!.status).toBe('failed');
      await study.send('retry'); // The hung tool must have released the study lock.
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect((await agents.getSession(sessionId))!.status).toBe('queued');
    } finally {
      release?.();
      hook.mockRestore();
      await run;
      mocked.responses = [];
    }
  }

  it('does not expire a claim while fresh progress is being committed', async () => {
    const { sessionId } = await executionFixture();
    const { expireStalledTeachingTurns } = await import('@/lib/server/pbl-v3/execution-watchdog');
    await agents.claimNextSession('progress-race', process.pid, {
      sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await expireExecution(sessionId);
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT id FROM agent_sessions WHERE id=$1 FOR SHARE', [sessionId]);
      await db.query(
        'UPDATE pbl_v3_roles SET execution_progress_at=clock_timestamp() WHERE session_id=$1',
        [sessionId],
      );
      await expireStalledTeachingTurns();
      expect((await agents.getSession(sessionId))!.status).toBe('running');
      await db.query('COMMIT');
      await expireStalledTeachingTurns();
      expect((await agents.getSession(sessionId))!.status).toBe('running');
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  });

  it.each(['discarded', 'releasing'] as const)(
    'never renews a grant for a %s environment even if an old worker reports progress',
    async (intent) => {
      const { study, sessionId } = await executionFixture();
      const { recordTeachingProgress } = await import('@/lib/server/pbl-v3/execution-watchdog');
      const claim = await agents.claimNextSession('retired-environment', process.pid, {
        sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      const row = await store.get(study.id, principal.ownerId);
      await pool.query(
        "UPDATE sandbox_session_grants SET expires_at=clock_timestamp()-interval '1 second' WHERE session_id=$1",
        [sessionId],
      );
      if (intent === 'discarded')
        await pool.query('UPDATE pbl_v3_studies SET archive_discard=$2 WHERE id=$1', [
          study.id,
          JSON.stringify({ environmentId: row.environment_id }),
        ]);
      else
        await pool.query('UPDATE pbl_v3_studies SET idle_turn_cleanup=$2 WHERE id=$1', [
          study.id,
          JSON.stringify({ environmentId: row.environment_id, releasing: true }),
        ]);
      expect(
        await recordTeachingProgress({
          sessionId,
          ownerId: principal.ownerId,
          workerId: 'retired-environment',
          attempt: claim!.attempt,
        }),
      ).toBe(true);
      expect(
        (
          await pool.query(
            'SELECT expires_at<=clock_timestamp() AS expired FROM sandbox_session_grants WHERE session_id=$1',
            [sessionId],
          )
        ).rows[0]?.expired,
      ).toBe(true);
      expect(
        await (await SandboxStore.open()).sessionGrant(sessionId, principal.ownerId),
      ).toBeNull();
    },
    // Real PG fixture setup includes environment preparation and role admission.
    // Keep the runtime's 250 ms SQL fences intact while allowing CI fixture contention.
    15_000,
  );

  it('opens earlier milestone history without mixing it into the live transcript', async () => {
    const lab = installedProject({ id: 'greeting-python-lab', version: '1.2.0' });
    const study = await unpreparedStudy(lab);
    const [first, second] = lab.definition.milestones;
    const position = { milestoneId: second.id, milestoneIndex: 1, stageIndex: 0 };
    await pool.query(
      "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{position}',$2::jsonb) WHERE id=$1",
      [study.id, JSON.stringify(position)],
    );
    const addDiscussion = async (milestoneId: string, text: string) => {
      const sessionId = `history-${randomUUID()}`;
      await agents.createSession({
        id: sessionId,
        ownerId: principal.ownerId,
        stageId: 'classroom',
        prompt: 'Teaching history',
        status: 'succeeded',
      });
      await pool.query(
        `INSERT INTO pbl_v3_roles(session_id,study_id,role,context_key,stage_key)
         VALUES($1,$2,'discussion',$3,$4)`,
        [sessionId, study.id, milestoneId, `${milestoneId}:0`],
      );
      await agents.appendControlEvent(sessionId, {
        ts: Date.now(),
        type: 'user_message',
        data: { text },
      });
      return {
        sessionId,
        milestoneId,
        role: 'discussion',
        through: await agents.lastEventSeq(sessionId),
      };
    };
    const older = await addDiscussion(first.id, 'Earlier learner message');
    const current = await addDiscussion(second.id, 'Current learner message');
    const view = await learningView(principal, study.id, { passive: true });
    expect(view.conversationHistory).toEqual([current, older]);
    expect(JSON.stringify(view.conversation)).toContain('Current learner message');
    expect(JSON.stringify(view.conversation)).not.toContain('Earlier learner message');

    const { conversationPage } = await import('@/lib/server/pbl-v3/conversation-page');
    const page = await conversationPage(
      principal,
      new URLSearchParams({
        id: study.id,
        sessionId: older.sessionId,
        through: String(older.through),
      }),
    );
    expect(JSON.stringify(page.conversation)).toContain('Earlier learner message');
    expect((await store.get(study.id, principal.ownerId)).state.position).toEqual(position);
  });

  it('bounds a multi-call turn and pages every saved message without replaying snapshots', async () => {
    const study = await freshStudy();
    onTestFinished(async () => {
      const own = await store.get(study.id, principal.ownerId);
      await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
        own.environment_id,
      ]);
    });
    const queued = (await study.send('begin')) as { sessionId: string };
    const { readConversationHistory, readConversationPage, CONVERSATION_BYTES } =
      await import('@/lib/server/pbl-v3/conversation-history');
    const { conversationPage } = await import('@/lib/server/pbl-v3/conversation-page');
    const bodies = Array.from(
      { length: 115 },
      (_, index) => `Message ${index}: ` + 'x'.repeat(index === 15 ? 1_200_000 : 14_000),
    );
    bodies.push('Current complete reply: ' + 'y'.repeat(700_000));
    const largeToolResult = { content: [{ type: 'text', text: 'tool output '.repeat(60_000) }] };
    // This contract measures history reads, not per-event commit throughput. Keep the
    // real append/sequence path, but commit each fixture phase once rather than 1,389 times.
    await store.transaction(async (db) => {
      const events = new PgAgentSessionStore(db, { withTransaction: (body) => body(db) });
      for (const [index, text] of bodies.entries()) {
        for (const [type, content] of [
          ['message_start', ''],
          ['message_update', text.slice(0, 30)],
          [index === bodies.length - 1 ? 'message_update' : 'message_end', text],
        ])
          await events.appendControlEvent(queued.sessionId, {
            ts: Date.now(),
            type,
            data: { message: { role: 'assistant', content: [{ type: 'text', text: content }] } },
          });
      }
      await events.appendControlEvent(queued.sessionId, {
        ts: Date.now(),
        type: 'tool_execution_end',
        data: { toolName: 'read_file', toolCallId: 'large-history-tool', result: largeToolResult },
      });
    });
    const initial = await learningView(principal, study.id, { passive: true });
    const initialPart = initial.conversation
      ?.flatMap((entry) => entry.parts)
      .findLast((part) => part.kind === 'text');
    await store.transaction(async (db) => {
      const events = new PgAgentSessionStore(db, { withTransaction: (body) => body(db) });
      for (let index = 0; index < 1040; index++)
        await events.appendControlEvent(queued.sessionId, {
          ts: Date.now(),
          type: 'tool_execution_update',
          data: {
            toolName: 'list_files',
            toolCallId: 'many-tool-events',
            partialResult: { index },
          },
        });
    });
    const through = await agents.lastEventSeq(queued.sessionId);
    const live = await readConversationHistory(pool, queued.sessionId, through, 30);
    expect(live.length).toBeLessThanOrEqual(32); // durable learner and current-message anchors
    expect(
      live.some((event) => (event.data as { pblHistoryBefore?: boolean }).pblHistoryBefore),
    ).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(live))).toBeLessThan(CONVERSATION_BYTES + 750_000);
    expect(JSON.stringify(live).includes(bodies.at(-1)!)).toBe(true);
    const view = await learningView(principal, study.id, { passive: true });
    expect(Buffer.byteLength(JSON.stringify(view.conversation))).toBeLessThan(
      CONVERSATION_BYTES + 750_000,
    );
    expect(JSON.stringify(view.conversation).includes(bodies.at(-1)!)).toBe(true);
    expect(
      view.conversation?.flatMap((entry) => entry.parts).findLast((part) => part.kind === 'text')
        ?.id,
    ).toBe(initialPart?.id);
    expect(view.conversationHistory).toContainEqual({
      sessionId: queued.sessionId,
      through,
      role: 'discussion',
      milestoneId: view.state.position.milestoneId,
    });

    // New updates must not move the frozen history window or change its cursors.
    await agents.appendControlEvent(queued.sessionId, {
      ts: Date.now(),
      type: 'message_update',
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'NEWER_UPDATE_NOT_IN_SNAPSHOT' }],
        },
      },
    });
    const seen = new Set<number>();
    const restored: string[] = [];
    let before: number | null = null;
    for (let count = 0; count < 40; count++) {
      const page = await readConversationPage(pool, queued.sessionId, through, before);
      expect(page.events.length).toBeGreaterThan(0);
      expect(page.events.length).toBeLessThanOrEqual(80);
      if (Buffer.byteLength(JSON.stringify(page.events)) > CONVERSATION_BYTES + 10_000)
        expect(page.events).toHaveLength(1);
      for (const event of page.events) {
        expect(seen.has(event.id)).toBe(false);
        seen.add(event.id);
        const data = event.data as { message?: { role: string; content: { text: string }[] } };
        if (data.message?.role === 'assistant') restored.push(data.message.content[0].text);
      }
      if (!page.nextBefore) break;
      expect(page.nextBefore).toBeLessThan(before ?? through + 1);
      before = page.nextBefore;
      if (count === 39) throw new Error('History pagination did not terminate');
    }
    expect(restored.map(digest).sort()).toEqual(bodies.map(digest).sort());
    const renewals = mocked.renewals.length,
      creates = mocked.creates.length;
    const params = new URLSearchParams({
      id: study.id,
      sessionId: queued.sessionId,
      through: String(through),
    });
    const response = await conversationPage(principal, params);
    expect(response.through).toBe(through);
    expect(JSON.stringify(response)).not.toContain('NEWER_UPDATE_NOT_IN_SNAPSHOT');
    expect(response.nextBefore).not.toBeNull();
    const displayed: string[] = [];
    let toolRestored = false;
    let projected = response;
    for (let count = 0; count < 40; count++) {
      for (const entry of projected.conversation)
        if (entry.speaker !== 'user')
          for (const part of entry.parts) if (part.kind === 'text') displayed.push(part.text);
      for (const entry of projected.conversation)
        for (const part of entry.parts)
          if (part.kind === 'tool' && part.id.includes('large-history-tool'))
            toolRestored =
              digest((part.result as typeof largeToolResult)?.content?.[0]?.text ?? '') ===
              digest(largeToolResult.content[0].text);
      if (!projected.nextBefore) break;
      projected = await conversationPage(
        principal,
        new URLSearchParams({
          ...Object.fromEntries(params),
          before: String(projected.nextBefore),
        }),
      );
      if (count === 39) throw new Error('Projected history pagination did not terminate');
    }
    expect(displayed.map(digest).sort()).toEqual(bodies.map(digest).sort());
    expect(toolRestored).toBe(true);
    await expect(
      conversationPage({ ...principal, ownerId: 'another-learner' }, params),
    ).rejects.toMatchObject({ status: 404 });
    expect(mocked.renewals).toHaveLength(renewals);
    expect(mocked.creates).toHaveLength(creates);
    await expect(
      conversationPage(
        principal,
        new URLSearchParams({ ...Object.fromEntries(params), before: '-1' }),
      ),
    ).rejects.toMatchObject({ status: 400 });
    const other = await store.create(
      {
        ownerId: principal.ownerId,
        stageId: randomUUID(),
        sceneId: 'scene',
        projectId: project.ref.id,
        version: project.ref.version,
      },
      startOrchestration(project.definition),
    );
    await expect(
      conversationPage(
        principal,
        new URLSearchParams({ ...Object.fromEntries(params), id: other.id }),
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect((await agents.getSession(queued.sessionId))!.status).toBe('queued');
    const row = await store.get(study.id, principal.ownerId);
    await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
      row.environment_id,
    ]);
  }, 15000);

  it('keeps the last snapshot of every interrupted message across retry attempts', async () => {
    const study = await freshStudy();
    onTestFinished(async () => {
      const own = await store.get(study.id, principal.ownerId);
      await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
        own.environment_id,
      ]);
    });
    const queued = (await study.send('begin')) as { sessionId: string };
    for (let attempt = 0; attempt < 2; attempt++) {
      const worker = `snapshot-worker-${attempt}`;
      const claimed = await agents.claimNextSession(worker, process.pid, {
        sessionId: queued.sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      for (let message = 0; message < 2; message++) {
        await agents.appendRunEvent(queued.sessionId, worker, {
          type: 'message_start',
          ts: Date.now(),
          attempt: claimed!.attempt,
          data: { message: { role: 'assistant', content: [] } },
        });
        for (let frame = 0; frame < 3; frame++)
          await agents.appendRunEvent(queued.sessionId, worker, {
            type: 'message_update',
            ts: Date.now(),
            attempt: claimed!.attempt,
            data: {
              message: {
                role: 'assistant',
                content: [
                  { type: 'thinking', thinking: `Reasoning ${attempt}:${message}:${frame}` },
                  { type: 'text', text: `Partial ${attempt}:${message}:${frame}` },
                ],
              },
            },
          });
      }
      await agents.appendRunEvent(queued.sessionId, worker, {
        type: 'session_end',
        ts: Date.now(),
        attempt: claimed!.attempt,
        data: { status: 'failed', error: '[MODEL_REQUEST_IDLE_TIMEOUT] timed out' },
      });
      await agents.finishSession(queued.sessionId, worker, {
        status: 'failed',
        error: '[MODEL_REQUEST_IDLE_TIMEOUT] timed out',
        expectedAttempt: claimed!.attempt,
      });
      if (!attempt) await study.send('retry');
    }
    const { readConversationHistory } = await import('@/lib/server/pbl-v3/conversation-history');
    const events = await readConversationHistory(
      pool,
      queued.sessionId,
      await agents.lastEventSeq(queued.sessionId),
      1000,
    );
    expect(events.filter((e) => e.type === 'message_update')).toHaveLength(4);
    const view = await learningView(principal, study.id, { passive: true });
    for (let attempt = 0; attempt < 2; attempt++)
      for (let message = 0; message < 2; message++) {
        expect(JSON.stringify(view.conversation)).toContain(`Partial ${attempt}:${message}:2`);
        expect(JSON.stringify(view.conversation)).toContain(`Reasoning ${attempt}:${message}:2`);
      }
    expect(view.roleRun).toMatchObject({
      status: 'failed',
      canRetry: true,
      failure: 'timeout',
      failureCode: 'MODEL_REQUEST_IDLE_TIMEOUT',
    });
  });

  it('bounds long evidence histories and oversized records while retaining complete quantitative totals', async () => {
    const study = await freshStudy();
    const started = (await study.send('begin')) as { sessionId: string };
    const row = await store.get(study.id, principal.ownerId);
    const size = 6005;
    await pool.query(
      `INSERT INTO pbl_v3_events(study_id,sequence,event)
      SELECT $1,$2+g,jsonb_build_object('type','decision.recorded','milestoneId','greeting','decisionId','format','chosen',CASE WHEN g%2=0 THEN 'format' ELSE 'concat' END)
      FROM generate_series(1,$3::int) g`,
      [study.id, row.state.lastSequence, size],
    );
    await pool.query(`INSERT INTO pbl_v3_events(study_id,sequence,event) VALUES($1,$2,$3)`, [
      study.id,
      row.state.lastSequence + size + 1,
      JSON.stringify({
        type: 'artifact.recorded',
        artifact: { kind: 'plan', milestoneId: 'greeting' },
        content: 'OVERSIZED_ORCHESTRATION_' + 'x'.repeat(100000),
      }),
    ]);
    await pool.query(
      `UPDATE pbl_v3_studies SET state=jsonb_set(jsonb_set(state,'{lastSequence}',to_jsonb($2::int)),'{status}','"completed"'),revision=revision+1 WHERE id=$1`,
      [study.id, row.state.lastSequence + size + 1],
    );
    await pool.query(
      `INSERT INTO pbl_v3_evidence(study_id,milestone_id,stage_index,kind,actor,detail)
      SELECT $1,'greeting',0,'file-edit','learner',jsonb_build_object('text',repeat('x',2000),'number',g) FROM generate_series(1,$2::int) g`,
      [study.id, size],
    );
    const current = await store.get(study.id, principal.ownerId);
    await recordLearningEvidence(pool, current, 'learner', 'file-edit', {
      text: 'OVERSIZED_FILE_' + 'x'.repeat(100000),
    });
    const seq = await agents.lastEventSeq(started.sessionId);
    await pool.query(
      `INSERT INTO agent_session_events(session_id,seq,ts,attempt,type,data)
      SELECT $1,$2+g,0,0,'user_message',jsonb_build_object('text',repeat('y',2000),'pblOpening',false) FROM generate_series(1,$3::int) g`,
      [started.sessionId, seq, size],
    );
    await agents.appendControlEvent(started.sessionId, {
      ts: Date.now(),
      type: 'message_end',
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'The most recent discussion remains visible.' }],
        },
      },
    });
    await agents.appendControlEvent(started.sessionId, {
      ts: Date.now(),
      type: 'message_end',
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'OVERSIZED_CONVERSATION_' + 'z'.repeat(100000) }],
        },
      },
    });
    await pool.query("UPDATE agent_sessions SET status='succeeded' WHERE id=$1", [
      started.sessionId,
    ]);
    const report = await learningReport(principal, study.id);
    expect(report.truncated).toBe(true);
    expect(report.evidence.length).toBeLessThanOrEqual(2000);
    expect(report.conversations.flatMap((c) => c.messages).length).toBeLessThanOrEqual(1000);
    const textSize =
      report.evidence.reduce(
        (n, e) =>
          n +
          e.detail.length +
          (e.learnerText?.answer.length ?? 0) +
          (e.learnerText?.rationale?.length ?? 0) +
          (e.decisionContext?.question.length ?? 0) +
          (e.decisionContext?.answerLabel.length ?? 0),
        0,
      ) + report.conversations.flatMap((c) => c.messages).reduce((n, m) => n + m.text.length, 0);
    expect(textSize).toBeLessThanOrEqual(240000);
    expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThan(1000000);
    expect(JSON.stringify(report)).not.toContain('OVERSIZED_');
    expect(report.evidence.some((e) => e.detail.includes(`"number": ${size}`))).toBe(true);
    expect(
      report.conversations
        .flatMap((c) => c.messages)
        .some((m) => m.text === 'The most recent discussion remains visible.'),
    ).toBe(true);
    expect(report.counts['decision.recorded']).toBe(size);
    expect(report.facts).toMatchObject({
      learnerTurns: size,
      assistantTurns: 1,
      decisions: 1,
      decisionChanges: size - 1,
      fileEdits: size + 1,
    });
    expect(
      (
        await pool.query('SELECT count(*)::int AS n FROM pbl_v3_evidence WHERE study_id=$1', [
          study.id,
        ])
      ).rows[0].n,
    ).toBe(size + 1);
    mocked.reportAnalysis.mockReset().mockResolvedValueOnce({ findings: [], omitted: true });
    expect(
      (await generateLearningReport(principal, study.id, new AbortController().signal)).analysis
        ?.omitted,
    ).toBe(true);
    expect(mocked.reportAnalysis.mock.calls[0]![1].truncated).toBe(true);
    await agents.softDeleteSession(started.sessionId, principal.ownerId);
  });
  it('recovers a never-claimed formal test and lets the learner retest the same source', async () => {
    const study = await freshStudy();
    await advanceTo(study.id, 4);
    const provider = E2BCompatibleSandboxProvider.prototype;
    const start = vi
      .spyOn(provider, 'startCommand')
      .mockRejectedValueOnce(new Error('Lost start response'));
    const settle = vi.spyOn(provider, 'settleUnclaimedCommand');
    const read = vi.spyOn(provider, 'readCommand');
    onTestFinished(() => {
      start.mockRestore();
      settle.mockRestore();
      read.mockRestore();
    });
    const result = (await study.send('evaluate')) as { id: string; state: string };
    const unknown = {
      id: result.id,
      state: 'unknown' as const,
      stdout: '',
      stderr: '',
      exitCode: null,
      truncated: false,
    };
    expect(result.state).toBe('unknown');
    read.mockResolvedValueOnce(unknown);
    expect(await study.send('collect', { evaluationId: result.id })).toMatchObject({
      pending: true,
    });
    expect(settle).not.toHaveBeenCalled();
    await pool.query(
      "UPDATE sandbox_commands SET created_at=clock_timestamp()-interval '65 seconds' WHERE id=$1",
      [result.id],
    );
    read.mockResolvedValueOnce({ ...unknown, state: 'running' });
    expect(await study.send('collect', { evaluationId: result.id })).toMatchObject({
      pending: true,
    });
    expect(settle).not.toHaveBeenCalled();
    read.mockResolvedValueOnce(unknown);
    await study.send('collect', { evaluationId: result.id });
    const interrupted = await store.get(study.id, principal.ownerId);
    expect(interrupted.evaluation).toBeNull();
    expect(interrupted.state.collected.greeting?.tests).toMatchObject({
      status: 'error',
      failureKind: 'infrastructure',
    });
    expect(settle).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    await study.send('evaluate');
    await study.send('collect');
    expect(
      (await store.get(study.id, principal.ownerId)).state.collected.greeting?.tests?.status,
    ).toBe('passed');
  });

  it('binds an assessment and preview label to a saved choice through collection and retry', async () => {
    const originalId = studyId;
    const originalApplication = project.application;
    const originalEvaluation = project.evaluations.greeting!;
    project.application = {
      title: 'Choice preview',
      description: 'Read-only intent',
      argv: ['python3', 'greeting.py'],
      port: 8000,
      healthPath: '/',
      decisionIds: ['format'],
    };
    project.evaluations.greeting = {
      ...originalEvaluation,
      decisionInputs: ['format'],
      cases: [
        {
          id: 'choice',
          argv: ['python3', '-c', 'import os; print(os.environ["OPENMAIC_PBL_DECISIONS"])'],
          stdout: '{"format": "concat"}\n',
        },
      ],
    };
    const fresh = await freshStudy();
    studyId = fresh.id;
    try {
      expect((await learningView(principal, studyId)).application?.choices).toEqual([]);
      await passStep();
      await command('decide', { decisionId: 'format', chosen: 'concat' });
      const expected = [
        { id: 'format', label: project.definition.decisions[0].desc, choice: 'Concatenation' },
      ];
      expect((await learningView(principal, studyId)).application?.choices).toEqual(expected);
      await command('next');
      await passStep();
      await passStep();
      const row = await store.get(studyId, principal.ownerId);
      expect(row.state.position.stageIndex).toBe(4);
      const request = { type: 'evaluate', id: randomUUID(), revision: row.revision };
      await commandStudy(principal, studyId, request);
      const pending = (await store.get(studyId, principal.ownerId)).evaluation!;
      expect(pending.evaluationCommand).toBeTruthy();
      await commandStudy(principal, studyId, request);
      expect((await store.get(studyId, principal.ownerId)).evaluation?.evaluationCommand).toBe(
        pending.evaluationCommand,
      );
      await command('collect');
      expect(
        (await store.get(studyId, principal.ownerId)).state.collected.greeting!.tests?.status,
      ).toBe('passed');
      expect((await learningView(principal, studyId)).application?.choices).toEqual(expected);
      await command('next');
      expect((await learningView(principal, studyId)).application?.choices).toEqual(expected);
    } finally {
      studyId = originalId;
      project.application = originalApplication;
      project.evaluations.greeting = originalEvaluation;
      await releasePreparationFixtures([fresh.id]);
    }
  });
  it('prepares once and runs the complete learning flow with actual Python tests', async () => {
    await command('prepare');
    // Earlier turns on this study were claimed without a reply, so its first step is still closed.
    expect((await learningView(principal, studyId)).actions).not.toContain('next');
    const taught = await chatTurn(studyId, 'Please teach me the idea.', [
      textResponse('A function receives a name and hands back the greeting.'),
    ]);
    expect(taught.session.status, taught.session.error).toBe('succeeded');
    expect((await collectedFor(studyId)).openedStages).toEqual([0]);
    await command('next');
    await expect(command('next')).rejects.toThrow('not available');
    await command('decide', { decisionId: 'format', chosen: 'format' });
    await command('next');
    expect((await learningView(principal, studyId)).decisionSummary).toEqual([
      {
        id: 'format',
        prompt: project.definition.decisions[0]!.desc,
        choice: project.definition.decisions[0]!.options.find((option) => option.id === 'format')!
          .label,
      },
    ]);
    await passStep();
    await passStep();
    expect((await store.get(studyId, principal.ownerId)).state.position.stageIndex).toBe(4);
    const service = await SandboxService.forOwner(principal);
    const environmentId = (await store.get(studyId, principal.ownerId)).environment_id!;
    const code = await service.readText(environmentId, 'greeting.py');
    expect(code).toBe(GREETING_CODE);
    // Simulate code changed by an external process, not an authorized generic file API.
    await writeFile(
      join(mocked.root, environmentId, 'greeting.py'),
      'def greet(name):\n    return "wrong"\n',
    );
    await command('evaluate');
    await command('collect');
    await expect(command('next')).rejects.toThrow('not available');
    await runTools('Please help me fix the failed greeting test.', async (config) => {
      // A failed test hands the step to the coder with the repair Skill and the recorded failure.
      expect((await store.roles(studyId)).find((b) => b.stage_key === 'greeting:4')?.role).toBe(
        'coder',
      );
      expect(config.systemPrompt).toContain(baseSkill('pbl-repair'));
      expect(config.systemPrompt).not.toContain(baseSkill('pbl-check'));
      expect(config.systemPrompt).toContain('"remediation":{');
      expect(config.systemPrompt).toContain('"testFeedback":');
      const current = await service.readText(environmentId, 'greeting.py');
      await invoke(config, 'read_file', { path: 'greeting.py' });
      await invoke(config, 'write_file', {
        path: 'greeting.py',
        text: code + '\n# repaired\n',
        expectedHash: digest(current),
      });
    });
    const evaluation = (await command('evaluate')) as { exitCode: number };
    expect(evaluation.exitCode).toBe(0);
    await command('collect');
    const tested = await store.get(studyId, principal.ownerId);
    expect(tested.state.collected.greeting!.tests?.status).toBe('passed');
    expect(tested.state.collected.greeting!.tests?.publicDiagnostics?.caseResults).toHaveLength(2);
    const completedId = tested.state.collected.greeting!.tests!.id;
    await commandStudy(principal, studyId, {
      id: randomUUID(),
      revision: 0,
      type: 'collect',
      evaluationId: completedId,
    });
    expect((await store.get(studyId, principal.ownerId)).revision).toBe(tested.revision);

    expect(tested.state.collected.greeting!.tests?.publicFeedback).toContain('2 checks passed');
    // A previous pass must not authorize progression while a newer run awaits collection.
    await command('evaluate');
    await expect(command('collect', { evaluationId: completedId })).rejects.toThrow(
      'pending evaluation changed',
    );

    expect((await learningView(principal, studyId)).actions).not.toContain('next');
    await expect(command('next')).rejects.toThrow('pending test result');
    expect((await store.get(studyId, principal.ownerId)).state.position.stageIndex).toBe(4);
    await command('collect');
    expect((await learningView(principal, studyId)).actions).toContain('next');
    await command('next');
    await command('quiz', { answers: [1] });
    const wrongQuiz = await learningView(principal, studyId);
    expect(wrongQuiz.state.collected.greeting!.quiz).toMatchObject({
      passed: false,
      score: 0,
      total: 1,
      answers: [1],
    });
    expect(wrongQuiz.questions[0].feedback).toMatchObject({ passed: false, selectedAnswer: 1 });
    expect(wrongQuiz.questions[0]).not.toHaveProperty('answer');
    expect(wrongQuiz.questions[0].feedback?.explanation).toBeUndefined();
    expect(wrongQuiz.actions).not.toContain('next');
    await expect(command('next')).rejects.toThrow('not available');
    // The repair passed tests, but was newer than the code-review checkpoint. Expiry at the
    // quiz must return to testing the restored version, not strand the learner at the quiz.
    mocked.missing.add(environmentId);
    await rm(join(mocked.root, environmentId), { recursive: true });
    await command('prepare');
    const recovered = await store.get(studyId, principal.ownerId);
    expect(recovered.environment_id).not.toBe(environmentId);
    expect(recovered.state.position.stageIndex).toBe(4);
    expect(recovered.state.collected.greeting).toMatchObject({
      tests: null,
      quiz: null,
      codeReviewCompleted: false,
      planReviewCompleted: true,
    });
    await command('evaluate');
    await command('collect');
    await command('next');
    await command('quiz', { answers: [0] });
    await command('next');
    await runTools('Please reflect on my results.', async (config) => {
      const tested = (await store.get(studyId, principal.ownerId)).state.collected.greeting!;
      // The recap reads what the host recorded, not what any earlier reply claimed.
      const mentor = (await store.roles(studyId)).find((binding) => binding.role === 'mentor')!;
      expect(mentor.stage_key).toBe('greeting:6');
      expect(config.initialContext).toContain(
        '{"stageKey":"greeting:6","startedBy":"learner_message"}',
      );
      expect(config.systemPrompt).toContain(baseSkill('pbl-recap'));
      expect(config.systemPrompt).toContain('"recordedEvidence"');
      expect(config.systemPrompt).toContain('2 checks passed');
      expect(config.systemPrompt).toContain(tested.tests!.revision.id);
      expect(config.systemPrompt).toContain('"score":1,"total":1');
      expect(config.systemPrompt).not.toContain('correctAnswer');
      expect(config.systemPrompt).not.toContain('internalDiagnostics');
    });
    expect((await learningView(principal, studyId)).actions).not.toContain('next');
    const recap = await chatTurn(studyId, 'I learned why return and print differ.', [
      textResponse('Yes: your greet hands the text back, and both names passed.'),
    ]);
    expect(recap.session.status, recap.session.error).toBe('succeeded');
    await command('next');
    const restored = await new LearningStore(pool).get(studyId, principal.ownerId);
    expect(restored.state.status).toBe('completed');
    expect(restored.state.collected.greeting).toMatchObject({
      recapCompleted: true,
      openedStages: [0, 2, 3, 6],
    });
    expect((await evidenceOf(studyId, 'artifact')).at(-1)?.detail).toMatchObject({
      artifactKind: 'final',
      files: { 'PLAN.md': GREETING_PLAN, 'greeting.py': GREETING_CODE },
    });
    expect((await learningView(principal, studyId)).actions).toEqual([]);
    expect(
      (await pool.query('SELECT count(*) FROM pbl_v3_events WHERE study_id=$1', [studyId])).rows[0]
        .count,
    ).toBe(String(restored.state.lastSequence));
  }, 60000);
  it('replaces a deleted role without resetting progress', async () => {
    const study = await freshStudy();
    const first = (await study.send('chat')) as { sessionId: string };
    const before = await store.get(study.id, principal.ownerId);
    await agents.softDeleteSession(first.sessionId, principal.ownerId);
    expect((await learningView(principal, study.id)).roleRun?.status).toBe('missing');
    const replacement = (await study.send('chat')) as { sessionId: string };
    expect(replacement.sessionId).not.toBe(first.sessionId);
    expect((await agents.getSession(replacement.sessionId))?.status).toBe('queued');
    expect(await agents.getSession(first.sessionId)).toBeNull();
    expect((await store.get(study.id, principal.ownerId)).state).toEqual(before.state);
    expect(await store.binding(replacement.sessionId)).toMatchObject({
      role: 'discussion',
      stage_key: 'greeting:0',
      feedback_seq: 1,
    });
    expect(
      (
        await pool.query('SELECT session_id FROM sandbox_session_grants WHERE session_id=$1', [
          first.sessionId,
        ])
      ).rows,
    ).toEqual([]);
    await agents.softDeleteSession(replacement.sessionId, principal.ownerId);
  });
  it('cancels despite a held learning lock and stale progress, while enforcing ownership', async () => {
    const study = await freshStudy();
    const queued = (await study.send('chat')) as { sessionId: string };
    let release!: () => void, entered!: () => void;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = store.exclusive(
      study.id,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
          entered();
        }),
    );
    await inside;
    const cancel = { id: randomUUID(), revision: 0, type: 'cancel' };
    try {
      await expect(
        commandStudy({ ...principal, ownerId: 'another-owner' }, study.id, cancel),
      ).rejects.toMatchObject({ status: 404 });
      expect(await agents.getCancelRequestedAt(queued.sessionId)).toBeNull();
      expect(await commandStudy(principal, study.id, cancel)).toEqual({ cancelRequested: true });
      expect(await agents.getCancelRequestedAt(queued.sessionId)).toBeTruthy();
    } finally {
      release();
      await blocked;
      await agents.softDeleteSession(queued.sessionId, principal.ownerId);
    }
  });
  it.each([
    ['401 unauthorized https://provider.invalid/?key=SECRET', 'authentication'],
    ['Teaching turn timed out after 120 seconds.', 'timeout'],
    ['PBL_CONTEXT_ACTIVE_TURN_CAPACITY: SECRET tool diagnostics', 'contextTurnCapacity'],
  ])('projects %s and retries without inventing student feedback', async (error, failure) => {
    const study = await freshTeachingStudy();
    const question = 'Can you explain the return value again?';
    const queued = (await study.send('chat', { text: question })) as { sessionId: string };
    const meta = await agents.claimNextSession('failure-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await agents.finishSession(queued.sessionId, 'failure-worker', {
      status: 'failed',
      expectedAttempt: meta!.attempt,
      error,
    });
    const view = await learningView(principal, study.id);
    expect(view.roleRun).toMatchObject({ status: 'failed', failure, canRetry: true });
    expect(JSON.stringify(view)).not.toContain('SECRET');
    expect(view.messages.at(-1)).toEqual({ role: 'user', text: question });
    // The opening had been delivered; a later failed turn does not take the exit back.
    expect(view.actions).toContain('next');
    const messages = await agents.listUserMessages(queued.sessionId);
    const binding = await store.binding(queued.sessionId);
    const state = (await store.get(study.id, principal.ownerId)).state;
    const retryId = randomUUID();
    await study.send('retry', { id: retryId });
    expect(await agents.listUserMessages(queued.sessionId)).toEqual(messages);
    expect((await store.binding(queued.sessionId))?.feedback_seq).toBe(binding?.feedback_seq);
    expect((await store.get(study.id, principal.ownerId)).state).toEqual(state);
    const retries = (await agents.readEventsAfter(queued.sessionId, 0, 1000)).filter(
      (event) => event.type === 'pbl_turn_retried',
    );
    expect(retries).toMatchObject([{ data: { pblRetryCommandId: retryId } }]);
    const retried = await agents.claimNextSession('failure-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const resumed = await teachingRunnerConfig({
      sessionId: queued.sessionId,
      ownerId: principal.ownerId,
      workerId: 'failure-worker',
      attempt: retried!.attempt,
      signal: new AbortController().signal,
    });
    // The retried run still answers the learner's own message, as the same turn of this step.
    expect(resumed.initialContext).toContain('"startedBy":"learner_message"');
    expect(resumed.historyWindow).toMatchObject({
      automaticEntry: false,
      studentTurns: binding!.feedback_seq,
    });
    await agents.finishSession(queued.sessionId, 'failure-worker', {
      status: 'cancelled',
      expectedAttempt: retried!.attempt,
    });
    expect((await learningView(principal, study.id)).roleRun).toMatchObject({
      status: 'cancelled',
      canRetry: true,
    });
  });
  it('protects real PG learning bindings from generic mutations and retains ordinary workspace editing', async () => {
    const row = await store.get(studyId, principal.ownerId),
      service = await SandboxService.forOwner(principal);
    await expect(
      service.writeText(row.environment_id!, 'greeting.py', 'bypass'),
    ).rejects.toMatchObject({ code: 'PBL_WORKSPACE_MANAGED' });
    await expect(
      service.startCommand(row.environment_id!, {
        requestId: randomUUID(),
        command: 'echo bypass',
      }),
    ).rejects.toMatchObject({ code: 'PBL_WORKSPACE_MANAGED' });
    await expect(
      service.grantSession(row.environment_id!, 'ordinary-agent', true, true),
    ).rejects.toMatchObject({ code: 'PBL_WORKSPACE_MANAGED' });
    await expect(service.create(randomUUID(), `pbl-${row.id}`)).rejects.toMatchObject({
      code: 'PBL_WORKSPACE_MANAGED',
    });
    const ordinary = await service.create(randomUUID(), 'ordinary-project');
    await service.writeText(ordinary.id, 'main.py', 'first');
    await service.compareAndWriteText(ordinary.id, 'main.py', 'new content', digest('first'));
    await expect(
      service.compareAndWriteText(ordinary.id, 'main.py', 'stale overwrite', digest('first')),
    ).rejects.toThrow('changed');
    expect(await service.readText(ordinary.id, 'main.py')).toBe('new content');
  });
  it('allows a fresh save after progress rejection while preserving file conflicts and successful receipts', async () => {
    const study = await freshStudy();
    let row = await store.get(study.id, principal.ownerId);
    row.state.status = 'waiting_for_student';
    row.state.position.stageIndex = 3;
    row.state.milestones[0].status = 'active';
    row.state.milestones[0].stageIndex = 3;
    row = await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    const service = await SandboxService.forOwner(principal);
    const path = 'greeting.py';
    const original = await service.readText(row.environment_id!, path);
    const stale = {
      id: randomUUID(),
      revision: row.revision,
      type: 'save',
      path,
      text: 'Learner draft',
      expectedHash: digest(original),
    };
    row = await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    await expect(commandStudy(principal, study.id, stale)).rejects.toMatchObject({
      status: 409,
      reason: 'PROGRESS_CHANGED',
    });
    expect(
      (
        await pool.query('SELECT 1 FROM pbl_v3_commands WHERE study_id=$1 AND id=$2', [
          study.id,
          stale.id,
        ])
      ).rowCount,
    ).toBe(0);
    expect(await service.readText(row.environment_id!, path)).toBe(original);
    const fresh = { ...stale, id: randomUUID(), revision: row.revision };
    await commandStudy(principal, study.id, fresh);
    expect(await service.readText(row.environment_id!, path)).toBe('Learner draft');
    const revision = (await store.get(study.id, principal.ownerId)).revision;
    await expect(commandStudy(principal, study.id, fresh)).resolves.toBeDefined();
    expect((await store.get(study.id, principal.ownerId)).revision).toBe(revision);
    await writeFile(join(mocked.root, row.environment_id!, path), 'Another writer');
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(
        commandStudy(principal, study.id, {
          ...fresh,
          id: randomUUID(),
          revision,
          text: 'Retained newer draft',
          expectedHash: digest('Learner draft'),
        }),
      ).rejects.toMatchObject({ status: 409, reason: 'WORKSPACE_FILE_CONFLICT' });
    expect(await service.readText(row.environment_id!, path)).toBe('Another writer');
    expect((await store.get(study.id, principal.ownerId)).revision).toBe(revision);
  });
  it.each(['original', 'saved', 'newer'])(
    'retries an interrupted Runtime save with the %s file on disk',
    async (version) => {
      const { submitStudyAction } = await import('@/lib/server/pbl-v3/study-service');
      await ensureRuntimeCommandSchema(pool);
      const { id } = await freshStudy();
      releaseStudyEnvironments(id);
      await advanceTo(id, 3);
      const row = await store.get(id, principal.ownerId);
      await registerStudyCourse(row.stage_id);
      const service = await SandboxService.forOwner(principal);
      const path = 'greeting.py';
      const read = () => service.readText(row.environment_id!, path);
      const original = await read();
      const request = {
        id: randomUUID(),
        type: 'save',
        revision: row.revision,
        path,
        text: 'Learner edit',
        expectedHash: digest(original),
      };
      const submit = () => submitStudyAction(principal, id, request);
      mocked.rejectWrite = version === 'original';
      mocked.loseWriteAck = !mocked.rejectWrite;
      try {
        await expect(submit()).rejects.toThrow(
          mocked.rejectWrite ? 'Write refused' : 'Write acknowledgement lost',
        );
        expect(await read()).toBe(mocked.rejectWrite ? original : request.text);
        if (version === 'newer') {
          await writeFile(join(mocked.root, row.environment_id!, path), 'A later edit');
          await expect(submit()).rejects.toMatchObject({ reason: 'WORKSPACE_FILE_CONFLICT' });
          expect(await read()).toBe('A later edit');
          return;
        }
        // Leave acknowledgement loss enabled so a second write would fail the retry.
        mocked.rejectWrite = false;
        const { receipt } = await submit();
        expect(await read()).toBe(request.text);
        expect((await submit()).receipt).toEqual({ ...receipt, duplicate: true });
        expect((await store.get(id, principal.ownerId)).revision).toBe(receipt.seq);
        expect(await recordedEdits(id, 3)).toEqual([
          { actor: 'learner', path, text: request.text },
        ]);
      } finally {
        mocked.rejectWrite = false;
        mocked.loseWriteAck = false;
      }
    },
  );
  it('invalidates stored evidence before an ambiguous learner edit without losing the written content', async () => {
    const study = await freshStudy();
    // Plan and code accepted, standing at the tests.
    await advanceTo(study.id, 4);
    const accepted = await store.get(study.id, principal.ownerId);
    const state = structuredClone(accepted.state);
    state.position.stageIndex = 3; // back in code production, with that evidence still recorded
    state.milestones[0].stageIndex = 3;
    await pool.query('UPDATE pbl_v3_studies SET state=$2 WHERE id=$1', [
      study.id,
      JSON.stringify(state),
    ]);
    const row = await store.get(study.id, principal.ownerId);
    expect(row.state.collected.greeting).toMatchObject({
      planReviewCompleted: true,
      codeReviewCompleted: true,
      code: { revision: 0 },
    });
    const service = await SandboxService.forOwner(principal);
    const original = await service.readText(row.environment_id!, 'greeting.py');
    const edit = (path: string, text: string, expectedHash: string) =>
      commandStudy(principal, study.id, {
        id: randomUUID(),
        revision: row.revision,
        type: 'save',
        path,
        text,
        expectedHash,
      });
    await expect(edit('PLAN.md', 'bypass', digest(GREETING_PLAN))).rejects.toThrow('read-only');
    await expect(edit('greeting.py', 'new', digest('stale'))).rejects.toThrow('changed');
    expect((await store.get(study.id, principal.ownerId)).state.collected).toEqual(state.collected);
    mocked.loseWriteAck = true;
    try {
      await expect(edit('greeting.py', 'new source', digest(original))).rejects.toThrow(
        'Write acknowledgement lost',
      );
    } finally {
      mocked.loseWriteAck = false;
    }
    const after = await store.get(study.id, principal.ownerId);
    expect(after.state.collected.greeting).toMatchObject({
      planReviewCompleted: true,
      codeReviewCompleted: false,
      tests: null,
      quiz: null,
      recapCompleted: false,
    });
    expect(await service.readText(row.environment_id!, 'greeting.py')).toBe('new source');
    // The step is open, so its exit stays. Leaving re-reads the saved files instead of
    // trusting the earlier record, and accepts exactly the version now on disk.
    expect((await learningView(principal, study.id)).actions).toContain('next');
    await study.send('next');
    const left = await store.get(study.id, principal.ownerId);
    expect(left.state.position.stageIndex).toBe(4);
    expect(left.state.collected.greeting).toMatchObject({
      codeReviewCompleted: true,
      code: {
        revision: 1,
        workspaceRevisionId: filesFingerprint({
          'PLAN.md': GREETING_PLAN,
          'greeting.py': 'new source',
        }),
      },
    });
    expect((await evidenceOf(study.id, 'artifact')).at(-1)?.detail).toMatchObject({
      artifactKind: 'code',
      files: { 'greeting.py': 'new source' },
    });
  });
  it('fences a stale role after progression', async () => {
    const roles = await store.roles(studyId),
      old = roles.find((r) => r.role === 'planner')!;
    await expect(
      teachingRunnerConfig({
        sessionId: old.session_id,
        ownerId: principal.ownerId,
        workerId: 'old',
        attempt: 1,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('changed');
  });
  it('renews on learner activity without changing progress and throttles repeated active reads', async () => {
    const study = await freshStudy();
    const before = await store.get(study.id, principal.ownerId);
    const count = mocked.renewals.length;
    expect((await learningView(principal, study.id)).environment?.ready).toBe(true);
    await learningView(principal, study.id);
    await touchEnvironment(store, before, await SandboxService.forOwner(principal));
    expect(mocked.renewals.slice(count)).toEqual([before.environment_id]);
    expect((await store.get(study.id, principal.ownerId)).revision).toBe(before.revision);
  });
  it('passively streams progress and workspace state without renewing or changing learner progress', async () => {
    const study = await freshStudy();
    const before = await store.get(study.id, principal.ownerId);
    const count = mocked.renewals.length;
    const observation = await learningView(principal, study.id, { passive: true });
    expect(observation.environment?.ready).toBe(true);
    const inspect = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'inspect');
    const read = vi.spyOn(SandboxService.prototype, 'readText');
    try {
      await learningView(principal, study.id, { passive: true, observation });
      const work = await workbenchView(principal, study.id, { passive: true });
      expect(work.environmentId).toBe(before.environment_id);
      expect(inspect).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(mocked.renewals.length).toBe(count);
      const after = await store.get(study.id, principal.ownerId);
      expect(after.revision).toBe(before.revision);
      expect(after.state).toEqual(before.state);
    } finally {
      inspect.mockRestore();
      read.mockRestore();
      await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
        before.environment_id,
      ]);
    }
  });

  it('pushes a new role opening and runner text through real PG notifications without a browser poll', async () => {
    const { learningEventResponse } = await import('@/lib/server/pbl-v3/event-stream');
    const { startAgentEventNotifyBus } =
      await import('@/lib/server/agent-runtime/event-notify-bus');
    mocked.liveNotifications = true;
    const bus = startAgentEventNotifyBus();
    await bus.connecting;
    const study = await freshStudy();
    const response = await learningEventResponse(principal, study.id, new AbortController().signal);
    const reader = response.body!.getReader();
    const readUntil = async (marker: string) => {
      let text = '';
      const reading = (async () => {
        while (!text.includes(marker)) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error('Learning stream ended early');
          text += new TextDecoder().decode(chunk.value);
        }
        return text;
      })();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          reading,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error('PG push missed its deadline')), 3_000);
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    };
    try {
      await readUntil('event: learning');
      const renewals = mocked.renewals.length;
      const queued = (await study.send('begin')) as { sessionId: string };
      await readUntil('"busy":true');
      const count = mocked.renewals.length;
      await store.transaction(async (db) => {
        await store.agentStore(db).appendControlEvent(queued.sessionId, {
          ts: Date.now(),
          type: 'message_update',
          data: {
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'Live lesson notification proof.' }],
            },
          },
        });
      });
      expect(await readUntil('Live lesson notification proof.')).toContain('event: learning');
      expect(mocked.renewals.length).toBe(count);
      expect(count).toBeGreaterThanOrEqual(renewals);
    } finally {
      await reader.cancel();
      await bus.stop();
      mocked.liveNotifications = false;
      const final = await store.get(study.id, principal.ownerId);
      await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
        final.environment_id,
      ]);
    }
  }, 15_000);

  it('rejects teaching submissions to an expired environment without posting or allocating', async () => {
    const study = await freshStudy();
    const original = await store.get(study.id, principal.ownerId);
    const created = mocked.creates.length;
    mocked.missing.add(original.environment_id!);
    await pool.query('UPDATE pbl_v3_studies SET environment_checked_at=NULL WHERE id=$1', [
      study.id,
    ]);
    try {
      for (const type of ['chat', 'retry', 'begin'])
        await expect(study.send(type)).rejects.toMatchObject({ reason: 'ENVIRONMENT_UNAVAILABLE' });
      expect(await store.roles(study.id)).toHaveLength(0);
      expect(mocked.creates).toHaveLength(created);
      const current = await store.get(study.id, principal.ownerId);
      expect(current.state).toEqual(original.state);
      expect(current.revision).toBe(original.revision);
    } finally {
      mocked.missing.delete(original.environment_id!);
    }
  });

  it('stops an aborted file read and leaves the study free for the next tool', async () => {
    const study = await freshStudy();
    onTestFinished(() => releasePreparationFixtures([study.id]));
    await pool.query(
      "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{position,stageIndex}','2') WHERE id=$1",
      [study.id],
    );
    const before = await store.get(study.id, principal.ownerId);
    const queued = (await study.send('chat')) as { sessionId: string };
    const meta = await agents.claimNextSession('abort-read-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const config = await teachingRunnerConfig({
      sessionId: queued.sessionId,
      ownerId: principal.ownerId,
      workerId: 'abort-read-worker',
      attempt: meta!.attempt,
      signal: new AbortController().signal,
    });
    const abort = new AbortController();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const original = SandboxService.prototype.readText;
    const read = vi
      .spyOn(SandboxService.prototype, 'readText')
      .mockImplementationOnce(async function (this: SandboxService, id, path, signal) {
        entered();
        await gate;
        return original.call(this, id, path, signal);
      });
    try {
      const tool = config.tools.find((t) => t.name === 'read_file')!;
      const operation = tool.execute(randomUUID(), { path: 'PLAN.md' }, abort.signal);
      const rejected = expect(operation).rejects.toThrow();
      await ready;
      abort.abort();
      release();
      await rejected;
      expect(read).toHaveBeenCalledTimes(1);
      // The study lock is released; the same turn can read the file again.
      const again = await invoke(config, 'read_file', { path: 'PLAN.md' });
      expect(JSON.parse((again.content[0] as { text: string }).text)).toMatchObject({
        path: 'PLAN.md',
        text: '',
        hash: digest(''),
      });
      expect((await store.get(study.id, principal.ownerId)).state).toEqual(before.state);
    } finally {
      release();
      read.mockRestore();
      await agents.finishSession(queued.sessionId, 'abort-read-worker', {
        status: 'succeeded',
        expectedAttempt: meta!.attempt,
      });
    }
  });

  it('keeps teaching tools available while lifecycle maintenance renews the same environment', async () => {
    const study = await freshStudy();
    // The planner's file tools are the ones that reach the environment.
    await pool.query(
      "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{position,stageIndex}','2') WHERE id=$1",
      [study.id],
    );
    const queued = (await study.send('chat')) as { sessionId: string };
    const meta = await agents.claimNextSession('renewal-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const config = await teachingRunnerConfig({
      sessionId: queued.sessionId,
      ownerId: principal.ownerId,
      workerId: 'renewal-worker',
      attempt: meta!.attempt,
      signal: new AbortController().signal,
    });
    await pool.query('UPDATE pbl_v3_studies SET environment_checked_at=NULL WHERE id=$1', [
      study.id,
    ]);
    let entered!: () => void, release!: () => void, contended!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const collision = new Promise<void>((resolve) => {
      contended = resolve;
    });
    const originalRenew = SandboxService.prototype.renew;
    const attempt = vi.spyOn(SandboxService.prototype, 'renew').mockImplementation(async function (
      this: SandboxService,
      id,
    ) {
      try {
        return await originalRenew.call(this, id);
      } catch (error) {
        contended();
        throw error;
      }
    });
    const renew = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'renew')
      .mockImplementationOnce(async () => {
        entered();
        await gate;
      });
    const refreshing = maintainStudy(store, study.id, principal.ownerId);
    try {
      await ready;
      const teaching = invoke(config, 'read_file', { path: 'PLAN.md' });
      const outcome = expect(teaching).resolves.toMatchObject({
        content: [{ type: 'text', text: expect.stringContaining('"path":"PLAN.md"') }],
      });
      await collision;
      release();
      await outcome;
      expect(renew).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await refreshing;
      renew.mockRestore();
      attempt.mockRestore();
      await agents.finishSession(queued.sessionId, 'renewal-worker', {
        status: 'succeeded',
        expectedAttempt: meta!.attempt,
      });
    }
  });
  it.each(['succeeded', 'failed'] as const)(
    'reuses a bound environment after deferred renewal %s without mistaking contention for success',
    async (background) => {
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const row = await store.get(study.id, principal.ownerId);
      const env = row.environment_id!;
      const creates = mocked.creates.length;
      await pool.query('UPDATE pbl_v3_studies SET environment_checked_at=NULL WHERE id=$1', [
        study.id,
      ]);
      let enterReconcile!: () => void, releaseReconcile!: () => void;
      let enterRenew!: () => void, releaseRenew!: () => void, collide!: () => void;
      const reconciled = new Promise<void>((r) => {
        enterReconcile = r;
      });
      const reconcileGate = new Promise<void>((r) => {
        releaseReconcile = r;
      });
      const renewing = new Promise<void>((r) => {
        enterRenew = r;
      });
      const renewGate = new Promise<void>((r) => {
        releaseRenew = r;
      });
      const contention = new Promise<void>((r) => {
        collide = r;
      });
      const originalReconcile = SandboxService.prototype.reconcile;
      const originalRenew = E2BCompatibleSandboxProvider.prototype.renew;
      const originalAttempt = SandboxService.prototype.renew;
      let pausedReconcile = false,
        pausedRenew = false;
      const reconcile = vi
        .spyOn(SandboxService.prototype, 'reconcile')
        .mockImplementation(async function (this: SandboxService, ...args) {
          const result = await originalReconcile.apply(this, args);
          if (args[0] === env && !pausedReconcile) {
            pausedReconcile = true;
            enterReconcile();
            await reconcileGate;
          }
          return result;
        });
      const renew = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'renew')
        .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
          if (args[0] === env && !pausedRenew) {
            pausedRenew = true;
            enterRenew();
            await renewGate;
            if (background === 'failed') throw new Error('Background renewal unavailable');
          }
          return originalRenew.apply(this, args);
        });
      const attempt = vi
        .spyOn(SandboxService.prototype, 'renew')
        .mockImplementation(async function (this: SandboxService, ...args) {
          try {
            return await originalAttempt.apply(this, args);
          } catch (error) {
            if (error instanceof SandboxError && error.reason === 'ENVIRONMENT_BUSY') collide();
            throw error;
          }
        });
      const safety = setTimeout(() => {
        releaseReconcile();
        releaseRenew();
      }, 5_000);
      const preparing = study.send('prepare').then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      let maintaining: Promise<unknown> | undefined;
      try {
        await reconciled;
        maintaining = maintainStudy(new LearningStore(pool), study.id, principal.ownerId).catch(
          (error) => error,
        );
        await renewing;
        releaseReconcile();
        await contention;
        releaseRenew();
        expect(await preparing).not.toHaveProperty('error');
        await maintaining;
        expect(renew).toHaveBeenCalledTimes(background === 'succeeded' ? 1 : 2);
        const after = await store.get(study.id, principal.ownerId);
        expect(after.environment_id).toBe(env);
        expect(after.state).toEqual(row.state);
        expect(mocked.creates.length).toBe(creates);
      } finally {
        clearTimeout(safety);
        releaseReconcile();
        releaseRenew();
        await Promise.allSettled([preparing, ...(maintaining ? [maintaining] : [])]);
        reconcile.mockRestore();
        renew.mockRestore();
        attempt.mockRestore();
      }
    },
    15_000,
  );

  it('finishes pending preparation after short process-wide renewal admission pressure', async () => {
    const study = await unpreparedStudy();
    onTestFinished(() => releasePreparationFixtures([study.id]));
    const sandboxStore = await SandboxStore.open();
    const capacity = Math.floor((pool.options.max ?? 10) / 2);
    let enterPreparation!: () => void, releasePreparation!: () => void;
    let enterCapacity!: () => void, releaseCapacity!: () => void, collide!: () => void;
    const preparing = new Promise<void>((r) => {
      enterPreparation = r;
    });
    const preparationGate = new Promise<void>((r) => {
      releasePreparation = r;
    });
    const saturated = new Promise<void>((r) => {
      enterCapacity = r;
    });
    const capacityGate = new Promise<void>((r) => {
      releaseCapacity = r;
    });
    const contention = new Promise<void>((r) => {
      collide = r;
    });
    let entered = false,
      held = 0;
    const original = SandboxService.prototype.renewForCheckpoint;
    const renew = vi
      .spyOn(SandboxService.prototype, 'renewForCheckpoint')
      .mockImplementation(async function (this: SandboxService, ...args) {
        if (args[0] === study.id && !entered) {
          entered = true;
          enterPreparation();
          await preparationGate;
        }
        try {
          return await original.apply(this, args);
        } catch (error) {
          if (error instanceof SandboxError && error.code === 'SANDBOX_BUSY') collide();
          throw error;
        }
      });
    const safety = setTimeout(() => {
      releasePreparation();
      releaseCapacity();
    }, 5_000);
    const preparation = study.send('prepare').then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const holders: Promise<unknown>[] = [];
    try {
      await preparing;
      for (let i = 0; i < capacity; i++)
        holders.push(
          sandboxStore.exclusive(randomUUID(), async () => {
            if (++held === capacity) enterCapacity();
            await capacityGate;
          }),
        );
      await saturated;
      releasePreparation();
      await contention;
      releaseCapacity();
      expect(await preparation).not.toHaveProperty('error');
      expect((await store.get(study.id, principal.ownerId)).environment_id).toBe(study.id);
    } finally {
      clearTimeout(safety);
      releasePreparation();
      releaseCapacity();
      await Promise.allSettled([preparation, ...holders]);
      renew.mockRestore();
    }
  }, 15_000);

  it.each(['initial', 'recovery'] as const)(
    'does not let deferred maintenance renew an unbound %s preparation and block its files',
    async (mode) => {
      const study = mode === 'initial' ? await unpreparedStudy() : await freshStudy();
      const fixtureIds = [study.id];
      onTestFinished(() => releasePreparationFixtures(fixtureIds));
      const previous = (await store.get(study.id, principal.ownerId)).environment_id;
      if (previous) {
        await study.send('checkpoint');
        mocked.missing.add(previous);
      }
      let preparingEnvironment: string | undefined;
      let enterList!: () => void,
        releaseList!: () => void,
        enterRenew!: () => void,
        releaseRenew!: () => void;
      const listing = new Promise<void>((resolve) => {
        enterList = resolve;
      });
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      const renewing = new Promise<void>((resolve) => {
        enterRenew = resolve;
      });
      const renewGate = new Promise<void>((resolve) => {
        releaseRenew = resolve;
      });
      const originalList = E2BCompatibleSandboxProvider.prototype.listWorkspace;
      const originalRenew = E2BCompatibleSandboxProvider.prototype.renew;
      let listed = false,
        maintenanceStarted = false,
        renewalEntered = false;
      const list = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'listWorkspace')
        .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
          if (!listed && args[0] !== previous) {
            preparingEnvironment = args[0];
            listed = true;
            enterList();
            await listGate;
          }
          return originalList.apply(this, args);
        });
      const renew = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'renew')
        .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
          if (args[0] === preparingEnvironment && maintenanceStarted) {
            renewalEntered = true;
            enterRenew();
            await renewGate;
          }
          return originalRenew.apply(this, args);
        });
      const safety = setTimeout(() => {
        releaseList();
        releaseRenew();
      }, 5_000);
      const preparation = study.send('prepare').then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      let maintenance: Promise<unknown> | undefined;
      try {
        await listing;
        maintenanceStarted = true;
        maintenance = maintainStudy(new LearningStore(pool), study.id, principal.ownerId)
          .catch((error) => error)
          .finally(() => {
            maintenanceStarted = false;
          });
        await Promise.race([renewing, maintenance]);
        // Another project remains independent while this project's preparation is paused.
        const other = await freshStudy();
        fixtureIds.push(other.id);
        expect((await store.get(other.id, principal.ownerId)).environment_id).not.toBe(study.id);
        releaseList();
        expect(await preparation).not.toHaveProperty('error');
        expect(renewalEntered).toBe(false);
        expect((await store.get(study.id, principal.ownerId)).environment_id).toBe(
          preparingEnvironment,
        );
      } finally {
        clearTimeout(safety);
        releaseList();
        releaseRenew();
        await Promise.allSettled([preparation, ...(maintenance ? [maintenance] : [])]);
        list.mockRestore();
        renew.mockRestore();
      }
    },
    15000,
  );

  it.each([true, false])(
    'renews an interrupted pending allocation before any file I/O (workspace ready: %s)',
    async (ready) => {
      const study = await unpreparedStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const row = await store.get(study.id, principal.ownerId);
      row.environment_recovery = { requestId: row.id };
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      const service = await SandboxService.forOwner(principal);
      await withLearningWorkspaceAccess(
        {
          ownerId: principal.ownerId,
          workspaceId: learningWorkspaceId(row.id),
          environmentIds: () => [row.id],
          operations: ['create', 'restore'],
        },
        () => service.create(row.id, learningWorkspaceId(row.id)),
      );
      await pool.query('UPDATE sandbox_environments SET workspace_ready=$2 WHERE id=$1', [
        row.id,
        ready,
      ]);
      let leased = false;
      const originalRenew = E2BCompatibleSandboxProvider.prototype.renew;
      const originalInitialize = E2BCompatibleSandboxProvider.prototype.initializeWorkspace;
      const originalList = E2BCompatibleSandboxProvider.prototype.listWorkspace;
      const renew = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'renew')
        .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
          if (args[0] === row.id) leased = true;
          return originalRenew.apply(this, args);
        });
      const initialize = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'initializeWorkspace')
        .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
          if (args[0] === row.id && !leased)
            throw new Error('Sandbox lease is expiring before initialization');
          return originalInitialize.apply(this, args);
        });
      const list = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'listWorkspace')
        .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
          if (args[0] === row.id && !leased)
            throw new Error('Sandbox lease is expiring before starter listing');
          return originalList.apply(this, args);
        });
      const creates = mocked.creates.length;
      try {
        await expect(study.send('prepare')).resolves.toBeDefined();
        expect((await store.get(study.id, principal.ownerId)).environment_id).toBe(row.id);
        expect(mocked.creates.length).toBe(creates);
      } finally {
        renew.mockRestore();
        initialize.mockRestore();
        list.mockRestore();
      }
    },
  );

  it.each([true, false])(
    'replaces a confirmed expired pending allocation in one request (workspace ready: %s)',
    async (ready) => {
      const study = await unpreparedStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      const row = await store.get(study.id, principal.ownerId);
      row.environment_recovery = { requestId: row.id };
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      const service = await SandboxService.forOwner(principal);
      await withLearningWorkspaceAccess(
        {
          ownerId: principal.ownerId,
          workspaceId: learningWorkspaceId(row.id),
          environmentIds: () => [row.id],
          operations: ['create', 'restore'],
        },
        () => service.create(row.id, learningWorkspaceId(row.id)),
      );
      await pool.query('UPDATE sandbox_environments SET workspace_ready=$2 WHERE id=$1', [
        row.id,
        ready,
      ]);
      mocked.missing.add(row.id);
      const creates = mocked.creates.length;
      await expect(study.send('prepare')).resolves.toBeDefined();
      const recovered = await store.get(row.id, principal.ownerId);
      expect(recovered.environment_id).not.toBe(row.id);
      expect(mocked.creates.slice(creates)).toEqual([recovered.environment_id]);
      expect((await learningView(principal, row.id)).environment?.ready).toBe(true);
    },
  );

  it('bounds replacement attempts when newly allocated preparation environments keep expiring', async () => {
    const study = await unpreparedStudy();
    onTestFinished(() => releasePreparationFixtures([study.id]));
    const creates = mocked.creates.length;
    const originalInspect = E2BCompatibleSandboxProvider.prototype.inspect;
    const inspect = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'inspect')
      .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
        if (mocked.creates.slice(creates).includes(args[0])) return null;
        return originalInspect.apply(this, args);
      });
    try {
      await expect(study.send('prepare')).rejects.toThrow('replacement expired');
      expect(mocked.creates.length - creates).toBe(2);
      expect((await store.get(study.id, principal.ownerId)).environment_id).toBeNull();
    } finally {
      inspect.mockRestore();
    }
  });

  it('keeps a long starter preparation leased and protects the final source snapshot', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [i ? `source-${i}.py` : 'PLAN.md', '# Starter\n']),
    );
    const selection = vi.spyOn(catalog, 'installedProject').mockReturnValue({ ...project, files });
    const study = await unpreparedStudy();
    onTestFinished(() => releasePreparationFixtures([study.id]));
    const originalRenew = E2BCompatibleSandboxProvider.prototype.renew;
    const originalWrite = E2BCompatibleSandboxProvider.prototype.writeText;
    const originalRead = E2BCompatibleSandboxProvider.prototype.readText;
    let elapsed = 0,
      expiresAt = 60_000;
    mocked.lifetimeMs = 60_000;
    const base = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => base + elapsed);
    const renew = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'renew')
      .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
        if (args[0] === study.id) expiresAt = Math.max(expiresAt, elapsed + args[2]);
        return originalRenew.apply(this, args);
      });
    const write = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'writeText')
      .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
        if (args[0] === study.id) {
          elapsed += 30_000;
          if (elapsed >= expiresAt) throw new Error('Lease expired during starter writes');
        }
        return originalWrite.apply(this, args);
      });
    const read = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'readText')
      .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
        if (args[0] === study.id) {
          elapsed += 8_000;
          if (elapsed >= expiresAt) throw new Error('Lease expired during source snapshot');
        }
        return originalRead.apply(this, args);
      });
    try {
      await expect(study.send('prepare')).resolves.toBeDefined();
      expect(elapsed).toBeGreaterThan(300_000);
      expect((await store.get(study.id, principal.ownerId)).environment_id).toBe(study.id);
      expect(renew.mock.calls.filter((args) => args[0] === study.id).length).toBeGreaterThan(2);
    } finally {
      selection.mockRestore();
      renew.mockRestore();
      write.mockRestore();
      read.mockRestore();
      clock.mockRestore();
      mocked.lifetimeMs = 300_000;
    }
  });

  it('restores a checkpoint with one durable allocation across an interrupted restore, clearing old evaluation and grants', async () => {
    const study = await freshStudy();
    const original = await store.get(study.id, principal.ownerId);
    const env = original.environment_id!;
    const service = await SandboxService.forOwner(principal);
    await writeFile(join(mocked.root, env, 'PLAN.md'), 'Saved plan');
    await study.send('checkpoint');
    await writeFile(join(mocked.root, env, 'PLAN.md'), 'Unsaved changes');
    const queued = (await study.send('chat')) as { sessionId: string };
    const claimed = await agents.claimNextSession('recovery-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await agents.finishSession(queued.sessionId, 'recovery-worker', {
      status: 'failed',
      expectedAttempt: claimed!.attempt,
    });
    await pool.query(
      'UPDATE pbl_v3_studies SET evaluation=$2,environment_checked_at=NULL WHERE id=$1',
      [
        study.id,
        JSON.stringify({
          id: randomUUID(),
          fingerprint: 'old',
          stageKey: 'greeting:0',
          startedAt: new Date().toISOString(),
        }),
      ],
    );
    mocked.missing.add(env);
    await rm(join(mocked.root, env), { recursive: true });
    const expired = await learningView(principal, study.id);
    expect(expired.environment).toEqual({ state: 'destroyed', ready: false });
    expect(expired.evaluation?.state).toBe('unavailable');
    const snapshot = studySnapshot(
      await learningView(principal, study.id, { passive: true, checkHealth: true }),
    );
    expect(snapshot.view.actions).toContain('prepare');
    expect(expired.id).toBe(study.id);
    const creates = mocked.creates.length;
    mocked.failImport = true;
    try {
      await expect(study.send('prepare')).rejects.toThrow('Interrupted restore');
    } finally {
      mocked.failImport = false;
    }
    const pending = await store.get(study.id, principal.ownerId);
    expect(pending.environment_id).toBe(env);
    const allocated = pending.environment_recovery!.requestId;
    expect(allocated).not.toBe(env);
    const restore = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'importWorkspace');
    try {
      const inspection = await service.reconcile(allocated, false);
      expect(inspection.workspaceReady).toBe(false);
      await learningView(principal, study.id);
      expect(restore).not.toHaveBeenCalled();
    } finally {
      restore.mockRestore();
    }
    await study.send('prepare'); // different browser command ID after reload, same allocation
    const recovered = await store.get(study.id, principal.ownerId);
    expect(recovered.environment_id).toBe(allocated);
    expect(recovered.evaluation).toBeNull();
    expect(mocked.creates.slice(creates)).toEqual([allocated]);
    expect(await service.readText(allocated, 'PLAN.md')).toBe('Saved plan');
    expect((await learningView(principal, study.id)).recovery?.checkpointRevision).toBe(1);
    expect(
      (
        await pool.query('SELECT * FROM sandbox_session_grants WHERE session_id=$1', [
          queued.sessionId,
        ])
      ).rowCount,
    ).toBe(0);
    await study.send('prepare');
    expect(mocked.creates.slice(creates)).toEqual([allocated]);
  });
  it('surfaces source-policy errors while keeping provider listing failures recoverable', async () => {
    const study = await freshStudy();
    const before = await store.get(study.id, principal.ownerId);
    const creates = mocked.creates.length;
    const selectedProject = vi.spyOn(catalog, 'installedProject').mockReturnValue({
      ...project,
      sourceRoots: ['src'],
    });
    const listing = vi
      .spyOn(SandboxService.prototype, 'listFiles')
      .mockResolvedValue(
        Array.from({ length: 257 }, (_, i) => ({ path: `src/${i}.py`, bytes: 0 })),
      );
    try {
      await expect(learningView(principal, study.id)).rejects.toMatchObject({
        code: 'SANDBOX_INVALID_REQUEST',
        status: 400,
        reason: 'PBL_SOURCE_COUNT',
      });
      selectedProject.mockReturnValue({
        ...project,
        sourceRoots: undefined,
        files: { '../outside.py': '' },
      });
      await expect(learningView(principal, study.id)).rejects.toMatchObject({
        code: 'SANDBOX_INVALID_REQUEST',
        reason: 'PBL_SOURCE_PATH',
      });
      selectedProject.mockReturnValue({ ...project, sourceRoots: ['src'] });
      // Structured provider failures still preserve progress instead of escaping the view.
      listing.mockRejectedValueOnce(new SandboxError('SANDBOX_UNAVAILABLE', 503, 'Unavailable'));
      const unavailable = await learningView(principal, study.id);
      expect(unavailable.environment).toEqual({ state: 'unknown', ready: false });
      expect(unavailable.id).toBe(study.id);
      expect(unavailable.state).toEqual(before.state);

      listing.mockResolvedValue([{ path: 'src/main.py', bytes: 0 }]);
      const ready = await learningView(principal, study.id);
      expect(ready.environment).toEqual({ state: 'running', ready: true });
      expect(ready.files).toEqual(['src/main.py']);
      expect(mocked.creates.length).toBe(creates);
      const after = await store.get(study.id, principal.ownerId);
      expect(after.environment_id).toBe(before.environment_id);
      expect(after.revision).toBe(before.revision);
      expect(after.state).toEqual(before.state);
    } finally {
      selectedProject.mockRestore();
      listing.mockRestore();
    }
  });
  it('keeps uncertain environments readable and never replaces them on a provider error', async () => {
    const study = await freshStudy();
    const before = await store.get(study.id, principal.ownerId);
    const creates = mocked.creates.length;
    mocked.failInspect = true;
    try {
      expect((await learningView(principal, study.id)).environment).toEqual({
        state: 'unknown',
        ready: false,
      });
      await expect(study.send('prepare')).rejects.toThrow('Provider unavailable');
    } finally {
      mocked.failInspect = false;
    }
    expect(mocked.creates.length).toBe(creates);
    expect((await store.get(study.id, principal.ownerId)).environment_id).toBe(
      before.environment_id,
    );
  });
  it('can restart an expired workspace without a checkpoint and reports that data loss', async () => {
    const study = await freshStudy();
    const before = await store.get(study.id, principal.ownerId);
    const env = before.environment_id!;
    mocked.missing.add(env);
    await rm(join(mocked.root, env), { recursive: true });
    await study.send('prepare');
    const view = await learningView(principal, study.id);
    expect(view.environment?.ready).toBe(true);
    expect(view.environmentId).not.toBe(env);
    expect(view.recovery?.checkpointRevision).toBe(0);
    const service = await SandboxService.forOwner(principal);
    expect(await service.readText(view.environmentId!, 'greeting.py')).toBe(
      project.files['greeting.py'],
    );
  });
  it('does not allocate twice when creation is uncertain and later discovered', async () => {
    const study = await freshStudy();
    const before = await store.get(study.id, principal.ownerId);
    mocked.missing.add(before.environment_id!);
    const creates = mocked.creates.length;
    mocked.loseCreateAck = mocked.hideDiscovery = true;
    try {
      await expect(study.send('prepare')).rejects.toThrow('Prepare or recover');
      await expect(study.send('prepare')).rejects.toThrow('Prepare or recover');
      expect(mocked.creates.length).toBe(creates + 1);
    } finally {
      mocked.loseCreateAck = mocked.hideDiscovery = false;
    }
    await study.send('prepare');
    expect(mocked.creates.length).toBe(creates + 1);
    expect((await learningView(principal, study.id)).environment?.ready).toBe(true);
  });

  it.each(['running', 'unknown'] as const)(
    'holds the coding exit while its required build is %s, and offers it after a collected pass',
    async (buildState) => {
      const codeStage = project.definition.milestones[0]!.stages[3]!;
      if (codeStage.kind !== 'produce') throw new Error('Expected code stage');
      const beforeRequired = codeStage.compileBeforeReview,
        beforeBuild = project.buildCommand;
      onTestFinished(() => {
        codeStage.compileBeforeReview = beforeRequired;
        project.buildCommand = beforeBuild;
      });
      codeStage.compileBeforeReview = true;
      project.buildCommand = 'python3 -m py_compile greeting.py';
      const study = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([study.id]));
      await advanceTo(study.id, 3);
      const original = E2BCompatibleSandboxProvider.prototype.readCommand;
      const observation = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'readCommand')
        .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
          return { ...(await original.apply(this, args)), state: buildState };
        });
      onTestFinished(() => observation.mockRestore());
      const opened = await enterStep(study.id, [
        readResponse('greeting.py'),
        toolResponse([await writeCall(study.id, 'greeting.py', GREETING_CODE)]),
        toolResponse([{ name: 'run_build', input: {} }]),
        toolResponse([{ name: 'collect_build', input: {} }]),
        textResponse('The code is written. Its build has not finished yet.'),
      ]);
      expect(opened.session.status, opened.session.error).toBe('succeeded');
      expect(opened.unused).toBe(0);
      const results = (await agents.readEventsAfter(opened.sessionId, 0, 1000))
        .filter((event) => event.type === 'tool_execution_end')
        .map(
          (event) =>
            event.data as {
              toolName: string;
              isError: boolean;
              result: { content: { text: string }[] };
            },
        );
      expect(results.map((result) => [result.toolName, result.isError])).toEqual([
        ['read_file', false],
        ['write_file', false],
        ['run_build', false],
        ['collect_build', false],
      ]);
      expect(JSON.parse(results[3]!.result.content[0]!.text)).toEqual({ pending: true });
      const pending = (await store.get(study.id, principal.ownerId)).evaluation!;
      expect(pending).toMatchObject({ purpose: 'compile', stageKey: 'greeting:3' });
      // The code was written and the reply delivered, so the step is open. A build in
      // flight still owns the workspace: no exit and no edits until its result is collected.
      expect((await collectedFor(study.id)).openedStages).toEqual([0, 2, 3]);
      const held = await learningView(principal, study.id);
      expect(held.actions).not.toContain('next');
      expect(held.evaluation).toMatchObject({ id: pending.id, purpose: 'compile' });
      await expect(study.send('next')).rejects.toThrow('Collect the pending test result');
      const save = (text: string, base: string) =>
        study.send('save', { path: 'greeting.py', text, expectedHash: digest(base) });
      const edited = GREETING_CODE + '\n# learner can still edit\n';
      await expect(save(edited, GREETING_CODE)).rejects.toMatchObject({
        reason: 'WORKBENCH_ACCESS_DENIED',
      });
      expect(await study.send('collect')).toEqual({ pending: true });

      observation.mockRestore();
      expect(await study.send('collect')).toMatchObject({ kind: 'compile', passed: true });
      expect((await learningView(principal, study.id)).actions).toContain('next');
      // A learner edit after the build is a version nobody has built.
      await save(edited, GREETING_CODE);
      await expect(study.send('next')).rejects.toMatchObject({
        status: 409,
        reason: 'PBL_EXIT_BUILD_REQUIRED',
      });
      const rebuilt = await chatTurn(study.id, 'Please build my version.', [
        toolResponse([{ name: 'run_build', input: {} }]),
        toolResponse([{ name: 'collect_build', input: {} }]),
        textResponse('Your version builds.'),
      ]);
      expect(rebuilt.session.status, rebuilt.session.error).toBe('succeeded');
      await study.send('next');
      const row = await store.get(study.id, principal.ownerId);
      expect(row.state.position.stageIndex).toBe(4);
      expect(row.state.collected.greeting!.code).toMatchObject({
        kind: 'code',
        workspaceRevisionId: filesFingerprint({ 'PLAN.md': GREETING_PLAN, 'greeting.py': edited }),
      });
    },
  );
  it.each(['compile', 'infrastructure'] as const)(
    'keeps %s assessment failure repairable without abandoning the test step',
    async (kind) => {
      const previousStudyId = studyId;
      const previousBuild = project.buildCommand;
      const previousEvaluation = project.evaluations.greeting!;
      onTestFinished(() => {
        studyId = previousStudyId;
        project.buildCommand = previousBuild;
        project.evaluations.greeting = previousEvaluation;
      });
      studyId = (await freshStudy()).id;
      let row = await store.get(studyId, principal.ownerId);
      row.state.position.stageIndex = 4;
      row.state.milestones[0]!.stageIndex = 4;
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      project.buildCommand = 'python3 -m py_compile greeting.py';
      project.evaluations.greeting = {
        ...previousEvaluation,
        prepare:
          kind === 'compile'
            ? ['python3', '-m', 'py_compile', 'greeting.py']
            : ['python3', '-c', 'raise RuntimeError("PRIVATE_FIXTURE")'],
      };
      const service = await SandboxService.forOwner(principal);
      const file = join(mocked.root, row.environment_id!, 'greeting.py');
      await writeFile(file, 'def greet(name)\n    return ""\n');
      await command('evaluate');
      expect((await workbenchView(principal, studyId)).canEdit).toBe(false);
      await command('collect');
      const view = await learningView(principal, studyId);
      expect(view.environment?.ready).toBe(true);
      expect(view.state.status).not.toBe('failed');
      expect(view.state.collected.greeting!.tests).toMatchObject({
        status: kind === 'compile' ? 'failed' : 'error',
        failureKind: kind,
      });
      expect(view.state.collected.greeting!.remediation?.kind).toBe(
        kind === 'compile' ? 'implementation_repair' : 'evaluation_recovery',
      );
      expect(view.actions).toEqual(expect.arrayContaining(['chat', 'edit', 'evaluate']));
      expect(view.actions).not.toContain('next');
      expect((await workbenchView(principal, studyId)).canEdit).toBe(true);
      await expect(command('next')).rejects.toThrow('not available');
      // A real learner edit remains possible after an unreliable assessment.
      const original = await service.readText(row.environment_id!, 'greeting.py');
      await command('save', {
        path: 'greeting.py',
        expectedHash: digest(original),
        text: original + '# learner inspection\n',
      });
      await runTools('Please help inspect this assessment problem.', async (config) => {
        if (kind === 'infrastructure')
          expect(config.systemPrompt).toContain('not confirmed learner error');
        const failedBuild = await invoke(config, 'run_build');
        expect(failedBuild).toBeDefined();
        const collected = await invoke(config, 'collect_build');
        const failedContent = collected.content[0]!;
        if (failedContent.type !== 'text') throw new Error('Expected a build receipt');
        expect(JSON.parse(failedContent.text)).toMatchObject({ passed: false });
        const current = await service.readText(row.environment_id!, 'greeting.py');
        await invoke(config, 'read_file', { path: 'greeting.py' });
        await invoke(config, 'write_file', {
          path: 'greeting.py',
          expectedHash: digest(current),
          text: 'def greet(name): return f"Hello, {name}!"\n',
        });
        await invoke(config, 'run_build');
        const passedContent = (await invoke(config, 'collect_build')).content[0]!;
        if (passedContent.type !== 'text') throw new Error('Expected a build receipt');
        expect(JSON.parse(passedContent.text)).toMatchObject({
          passed: true,
        });
      });
      project.evaluations.greeting = previousEvaluation;
      await command('evaluate');
      await command('collect');
      row = await store.get(studyId, principal.ownerId);
      expect(row.state.position.stageIndex).toBe(4);
      expect(row.state.collected.greeting!.tests?.status).toBe('passed');
      expect(row.state.collected.greeting!.remediation).toBeNull();
    },
    // Allocation, PG round trips and four real subprocesses need the bounded integration budget.
    60000,
  );
  it('does not relabel a healthy workspace as unavailable when reading test progress fails', async () => {
    const study = await freshStudy();
    const row = await store.get(study.id, principal.ownerId);
    row.state.position.stageIndex = 4;
    row.state.milestones[0]!.stageIndex = 4;
    await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    await study.send('evaluate');
    const observation = vi
      .spyOn(SandboxService.prototype, 'command')
      .mockRejectedValueOnce(new Error('Transient command query failure'));
    let view;
    try {
      view = await learningView(principal, study.id);
    } finally {
      observation.mockRestore();
    }
    expect(view.environment).toEqual({ state: 'running', ready: true });
    expect(view.evaluation?.state).toBe('unavailable');
    expect(studySnapshot(view).view.actions).not.toContain('prepare');
    // Unknown execution state is not permission to edit concurrently with a possible writer.
    expect((await workbenchView(principal, study.id)).canEdit).toBe(false);
    await study.send('collect');
    expect((await workbenchView(principal, study.id)).canEdit).toBe(true);
  });
  it('locks failed-test repair writes until collection while retaining the same test step', async () => {
    const study = await freshStudy();
    let row = await store.get(study.id, principal.ownerId);
    row.state.position.stageIndex = 4;
    row.state.milestones[0]!.stageIndex = 4;
    row.state.collected.greeting!.remediation = {
      id: randomUUID(),
      kind: 'implementation_repair',
      target: 'coder',
      reason: 'tests',
      attempt: 1,
      evaluationId: randomUUID(),
    };
    row.evaluation = {
      id: randomUUID(),
      fingerprint: 'pending',
      stageKey: stageKey(row),
      startedAt: new Date().toISOString(),
    };
    row = await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    const service = await SandboxService.forOwner(principal);
    const original = await service.readText(row.environment_id!, 'greeting.py');
    const save = async () =>
      commandStudy(principal, study.id, {
        id: randomUUID(),
        revision: (await store.get(study.id, principal.ownerId)).revision,
        type: 'save',
        path: 'greeting.py',
        text: original + '# learner repair\n',
        expectedHash: digest(original),
      });
    expect(await workbenchView(principal, study.id)).toMatchObject({
      canEdit: false,
      editReason: 'testing',
    });
    await expect(save()).rejects.toMatchObject({ reason: 'WORKBENCH_ACCESS_DENIED' });
    expect(await service.readText(row.environment_id!, 'greeting.py')).toBe(original);
    row = await store.get(study.id, principal.ownerId);
    row.evaluation = null;
    await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    expect(await workbenchView(principal, study.id)).toMatchObject({ canEdit: true });
    await expect(save()).resolves.toBeDefined();
    const view = await learningView(principal, study.id);
    expect(view.state.position.stageIndex).toBe(4);
    expect(view.role).toBe('coder');
    expect(await service.readText(row.environment_id!, 'greeting.py')).toBe(
      original + '# learner repair\n',
    );
  });
  it('retests a learner-amended plan and restores its passing checkpoint', async () => {
    const previousStudyId = studyId;
    const previousEvaluation = project.evaluations.greeting!;
    onTestFinished(() => {
      studyId = previousStudyId;
      project.evaluations.greeting = previousEvaluation;
    });
    studyId = (await freshStudy()).id;
    const row = await store.get(studyId, principal.ownerId);
    const environmentId = row.environment_id!;
    const service = await SandboxService.forOwner(principal);
    const originalPlan = await service.readText(environmentId, 'PLAN.md');
    const originalCode = await service.readText(environmentId, 'greeting.py');
    const originalPlanId = randomUUID();
    const collected = row.state.collected.greeting!;
    row.state.position.stageIndex = 4;
    row.state.milestones[0]!.stageIndex = 4;
    collected.plan = {
      kind: 'plan',
      id: originalPlanId,
      milestoneId: 'greeting',
      revision: 0,
      contentHash: digest(originalPlan),
      contentLength: originalPlan.length,
    };
    collected.planReviewCompleted = true;
    collected.code = {
      kind: 'code',
      id: randomUUID(),
      milestoneId: 'greeting',
      revision: 0,
      workspaceRevisionId: 'before-repair',
      value: 'Reviewed sandbox files',
    };
    await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    project.evaluations.greeting = {
      ...previousEvaluation,
      cases: [
        {
          id: 'plan-record',
          label: 'Plan record',
          argv: [
            'python3',
            '-c',
            'from pathlib import Path; print("pass" if "CHOICE = format" in Path("PLAN.md").read_text() else "missing")',
          ],
          stdout: 'pass\n',
        },
      ],
    };
    const save = (text: string, expectedHash: string) =>
      command('save', { path: 'PLAN.md', text, expectedHash });
    await expect(save('Early plan edit', digest(originalPlan))).rejects.toThrow('not available');
    await command('evaluate');
    await command('collect');
    expect((await learningView(principal, studyId)).state.collected.greeting!.tests?.status).toBe(
      'failed',
    );
    const learnerEdit = originalPlan + '\nClarify the chosen formatting approach.\n';
    await save(learnerEdit, digest(originalPlan));
    await expect(save('Stale plan edit', digest(originalPlan))).rejects.toThrow('changed');
    const amendedPlan = learnerEdit + '\nCHOICE = format\n';
    await runTools('Please add my selected format record to PLAN.md.', async (config) => {
      await invoke(config, 'read_file', { path: 'PLAN.md' });
      await invoke(config, 'write_file', {
        path: 'PLAN.md',
        text: amendedPlan,
        expectedHash: digest(learnerEdit),
      });
    });
    await command('evaluate');
    await expect(save('Edit during evaluation', digest(amendedPlan))).rejects.toMatchObject({
      reason: 'WORKBENCH_ACCESS_DENIED',
    });
    await command('collect');
    const tested = (await learningView(principal, studyId)).state.collected.greeting!;
    expect(tested.plan).toMatchObject({ contentHash: digest(amendedPlan), revision: 1 });
    expect(tested.plan!.id).not.toBe(originalPlanId);
    expect(tested.tests).toMatchObject({ status: 'passed', planArtifactId: tested.plan!.id });
    expect(tested.planReviewCompleted).toBe(false);
    expect(await service.readText(environmentId, 'greeting.py')).toBe(originalCode);
    expect(
      (
        await pool.query(
          "SELECT actor FROM pbl_v3_evidence WHERE study_id=$1 AND kind='file-edit' AND detail->>'path'='PLAN.md' ORDER BY id",
          [studyId],
        )
      ).rows,
    ).toEqual([{ actor: 'learner' }, { actor: 'coder' }]);
    await expect(save('Late plan edit', digest(amendedPlan))).rejects.toThrow('not available');
    await command('next');
    mocked.missing.add(environmentId);
    await rm(join(mocked.root, environmentId), { recursive: true });
    await command('prepare');
    const restored = await store.get(studyId, principal.ownerId);
    expect(restored.state.position.stageIndex).toBe(5);
    expect(restored.state.collected.greeting!.tests?.id).toBe(tested.tests!.id);
    expect(await service.readText(restored.environment_id!, 'PLAN.md')).toBe(amendedPlan);
  });
  it('integrates scoped files, command evidence, terminal controls and recovery without project previews', async (ctx) => {
    // The workspace file runner needs directory handles, which Windows Python lacks.
    if (onWindows) return ctx.skip();
    const fresh = await freshStudy();
    let row = await store.get(fresh.id, principal.ownerId);
    const environmentId = row.environment_id!;
    const sandbox = await SandboxService.forOwner(principal);
    const send = async (action: string, payload: Record<string, unknown> = {}) =>
      workbenchCommand(principal, row.id, {
        id: randomUUID(),
        revision: (await store.get(row.id, principal.ownerId)).revision,
        environmentId,
        epoch: await sandbox.workspaceEpoch(environmentId),
        action,
        ...payload,
      });
    await expect(send('run', { text: 'echo forbidden' })).rejects.toThrow('teaching review');
    row.state.position.stageIndex = 3;
    row.state.milestones[0]!.stageIndex = 3;
    row.state.collected.greeting!.codeReviewCompleted = true;
    row = await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    const originalRoots = project.sourceRoots;
    project.sourceRoots = ['src'];
    vi.stubEnv('OPENMAIC_SECRET_KEY', 'local-secret-'.repeat(4));
    vi.stubEnv('OPENMAIC_PREVIEW_GATEWAY_KEY', 'local-gateway-'.repeat(4));
    vi.stubEnv('OPENMAIC_APP_ORIGIN', 'https://app.example.com');
    vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', 'https://{id}.preview-example.net');
    try {
      await expect(
        workbenchCommand({ ...principal, ownerId: 'other' }, row.id, {
          id: randomUUID(),
          revision: row.revision,
          environmentId,
          action: 'stop',
        }),
      ).rejects.toMatchObject({ status: 404 });
      await expect(send('create', { path: 'tests/private.py', text: '' })).rejects.toThrow();
      await send('create', { path: 'src/new.py', text: 'print("hello")' });
      expect(
        (await store.get(row.id, principal.ownerId)).state.collected.greeting!.codeReviewCompleted,
      ).toBe(false);
      expect((await learningView(principal, row.id)).files).toContain('src/new.py');
      await expect(
        send('delete', { path: 'src/new.py', expectedHash: digest('wrong') }),
      ).rejects.toThrow('changed');
      await send('rename', {
        path: 'src/new.py',
        destination: 'src/moved.py',
        expectedHash: digest('print("hello")'),
      });
      await expect(send('delete', { path: 'PLAN.md', expectedHash: digest('') })).rejects.toThrow(
        'plan',
      );
      const result = await send('run', { text: 'python3 src/moved.py' });
      expect(result).toMatchObject({ state: 'exited', stdout: 'hello\n', exitCode: 0 });
      const terminal = (await send('terminal')) as { id: string };
      await send('input', { terminalId: terminal.id, data: 'echo hello\n', revision: 0 });
      expect(mocked.inputs.at(-1)).toBe('echo hello\n');
      let unlock!: () => void, locked!: () => void;
      const entered = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const lock = store.exclusive(row.id, async () => {
        locked();
        await new Promise<void>((resolve) => {
          unlock = resolve;
        });
      });
      await entered;
      try {
        await expect(
          send('input', { terminalId: terminal.id, data: 'x', revision: 0 }),
        ).resolves.toEqual({ accepted: true });
        expect(mocked.inputs.at(-1)).toBe('x');
      } finally {
        unlock();
        await lock;
      }

      await expect(fresh.send('checkpoint')).rejects.toThrow();
      await expect(send('preview', { port: 8000 })).rejects.toThrow('Unknown workbench operation');
      const busyTurn = (await fresh.send('chat')) as { sessionId: string };
      const worker = await agents.claimNextSession('preview-test-worker', process.pid, {
        sessionId: busyTurn.sessionId,
        leaseTtlMs: 30000,
        maxAttempts: 5,
      });
      const busyView = await workbenchView(principal, row.id);
      expect(busyView.canRun).toBe(false);
      expect(busyView.canEdit).toBe(false);
      expect(busyView.editReason).toBe('agent');
      expect(busyView).not.toHaveProperty('canPreview');
      expect(busyView).not.toHaveProperty('ports');
      await expect(
        send('input', { terminalId: terminal.id, data: 'forbidden' }),
      ).rejects.toMatchObject({ reason: 'WORKBENCH_ACCESS_DENIED' });
      await agents.finishSession(busyTurn.sessionId, 'preview-test-worker', {
        status: 'succeeded',
        expectedAttempt: worker!.attempt,
      });

      const oldGrant = new URL(
        issuePreviewGrant({ ownerId: principal.ownerId, environmentId, port: 8000, epoch: 0 }).url,
      );
      await expect(
        SandboxService.previewTarget(oldGrant.hash.slice(1), oldGrant.host),
      ).rejects.toMatchObject({ code: 'PBL_WORKSPACE_MANAGED' });
      const unsupportedScoped = new URL(
        issuePreviewGrant({
          ownerId: principal.ownerId,
          environmentId,
          port: 8000,
          epoch: 0,
          ...{ studyId: row.id },
        }).url,
      );
      await expect(
        SandboxService.previewTarget(unsupportedScoped.hash.slice(1), unsupportedScoped.host),
      ).rejects.toMatchObject({ code: 'PBL_WORKSPACE_MANAGED' });
      await store.exclusive(row.id, () => send('stop', { revision: 0 }));
      expect((await workbenchView(principal, row.id)).terminals[0]?.state).toBe('closed');
      await fresh.send('checkpoint');
      mocked.missing.add(environmentId);
      await fresh.send('prepare');
      const restored = await store.get(row.id, principal.ownerId);
      expect(restored.environment_id).not.toBe(environmentId);
      expect(
        await (
          await SandboxService.forOwner(principal)
        ).readText(restored.environment_id!, 'src/moved.py'),
      ).toBe('print("hello")');
      await expect(send('run', { text: 'echo old' })).rejects.toThrow('changed');
    } finally {
      project.sourceRoots = originalRoots;
    }
  }, 30000);

  it.each(['run', 'terminal'] as const)(
    'fences an admitted %s that reaches creation after Stop has succeeded',
    async (action) => {
      vi.stubEnv('OPENMAIC_SECRET_KEY', 'local-secret-'.repeat(4));
      vi.stubEnv('OPENMAIC_PREVIEW_GATEWAY_KEY', 'local-gateway-'.repeat(4));
      vi.stubEnv('OPENMAIC_APP_ORIGIN', 'https://app.example.com');
      vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', 'https://{id}.preview-example.net');
      const fresh = await freshStudy();
      let row = await store.get(fresh.id, principal.ownerId);
      row.state.position.stageIndex = 3;
      row.state.milestones[0]!.stageIndex = 3;
      row = await store.transaction((db) =>
        store.commit(db, row, { state: row.state, events: [] }),
      );
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const pause = async () => {
        entered();
        await gate;
      };
      const originalCommand = SandboxStore.prototype.reserveCommand;
      const originalTerminal = SandboxStore.prototype.reserveTerminal;
      const spy =
        action === 'run'
          ? vi.spyOn(SandboxStore.prototype, 'reserveCommand').mockImplementation(async function (
              this: SandboxStore,
              ...args
            ) {
              await pause();
              return originalCommand.apply(this, args);
            })
          : vi.spyOn(SandboxStore.prototype, 'reserveTerminal').mockImplementation(async function (
              this: SandboxStore,
              ...args
            ) {
              await pause();
              return originalTerminal.apply(this, args);
            });
      const request = {
        id: randomUUID(),
        revision: row.revision,
        environmentId: row.environment_id!,
        epoch: 0,
        action,
        text: 'echo should-not-start',
        port: 8000,
      };
      const pending = workbenchCommand(principal, row.id, request);
      const outcome = pending.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      try {
        await ready;
        await expect(
          workbenchCommand(principal, row.id, {
            ...request,
            id: randomUUID(),
            action: 'stop',
            revision: 0,
          }),
        ).resolves.toEqual({ stopped: true });
        release();
        expect(await outcome).toMatchObject({ error: { reason: 'WORKSPACE_STOPPED' } });
        const service = await SandboxService.forOwner(principal);
        expect(await service.listCommands(row.environment_id!)).toEqual([]);
        expect(await service.listTerminals(row.environment_id!)).toEqual([]);
        // Also reject an old submission that only reaches the server after Stop.
        await expect(
          workbenchCommand(principal, row.id, {
            ...request,
            id: randomUUID(),
            revision: (await store.get(row.id, principal.ownerId)).revision,
          }),
        ).rejects.toMatchObject({ reason: 'WORKSPACE_STOPPED' });
      } finally {
        release();
        await outcome;
        spy.mockRestore();
      }
    },
  );

  it('admits different learners independently and fails busy requests without exhausting PG', async () => {
    const first = await freshStudy(),
      second = await freshStudy();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const ready = new Promise<void>((r) => {
      entered = r;
    });
    const held = store.exclusive(first.id, async () => {
      entered();
      await gate;
    });
    await ready;
    try {
      const outcomes = await Promise.allSettled(
        Array.from({ length: 24 }, () => first.send('checkpoint')),
      );
      expect(outcomes.every((r) => r.status === 'rejected')).toBe(true);
      await expect(second.send('checkpoint')).resolves.toBeDefined();
      expect((await pool.query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
    } finally {
      release();
      await held;
    }
    await expect(first.send('checkpoint')).resolves.toBeDefined();
  }, 10000);

  it.each(['greeting-python-lab', 'greeting-java'])(
    'runs an unregistered imported %s course from pinned resources after its scene changes',
    async (projectId) => {
      const selected = installedProject({ id: projectId, version: '1.1.0' });
      const bundle = packageBuiltin(selected);
      const descriptor: ProjectDescriptor = JSON.parse(bundle.files['project.json']);
      const importedId = `imported-${projectId}`;
      descriptor.id = descriptor.definition.id = importedId;
      for (const role of ['mentor', 'discussion', 'planner', 'coder'] as const)
        descriptor.definition.agents[role].systemPrompt = 'Help me with this course task.';
      for (const binding of descriptor.teaching) {
        bundle.files[binding.entrypoint] = `PACKAGED SKILL ${binding.stage}`;
        for (const document of binding.documents)
          bundle.files[document] = `PACKAGED REFERENCE ${binding.stage}`;
      }
      const java = descriptor.runtime.profile === 'java';
      if (java)
        descriptor.runtime.application = {
          title: 'Java preview',
          description: 'Exercise the imported Java launcher.',
          argv: ['java', '-cp', '/tmp/pbl-project-build', 'Greeting', 'Ada'],
          port: 8000,
          healthPath: '/',
        };
      bundle.files['rubric/expected.txt'] = 'Hello, Ada!\nHello, Lin!\n';
      bundle.files['tests/private.py'] = java
        ? 'import subprocess,sys\nfor name in ["  Ada  ","Lin"]: print(subprocess.run(["java","-cp",sys.argv[1],"Greeting",name],check=True,text=True,stdout=subprocess.PIPE).stdout.strip())\n'
        : 'import pathlib,sys\nsys.path.insert(0,str(pathlib.Path.cwd()/"src"))\nfrom greeting import greet\nfor name in ["  Ada  ","Lin"]: print(greet(name))\n';
      bundle.files['tests/private.json'] = JSON.stringify({
        ...(java ? { prepare: ['javac', '-d', '{build}', 'src/Greeting.java'] } : {}),
        cases: [
          {
            id: 'course-owned-private-check',
            argv: ['python3', '{resources}/tests/private.py', ...(java ? ['{build}'] : [])],
            stdout: 'Hello, Ada!\nHello, Lin!\n',
          },
        ],
      });
      for (const milestone of descriptor.definition.milestones)
        descriptor.runtime.evaluations[milestone.id] = 'tests/private.json';
      const replacementDescriptor = JSON.stringify(descriptor);
      const mentorVoice = { providerId: 'custom-tts-studio', voiceId: 'guide' };
      const coderVoice = { ...mentorVoice, voiceId: 'builder' };
      if (!java) {
        descriptor.definition.agents.mentor.voiceConfig = mentorVoice;
        descriptor.definition.agents.coder.voiceConfig = coderVoice;
      }
      bundle.files['project.json'] = JSON.stringify(descriptor);
      const projectRef = await installProjectPackage(
        principal.ownerId,
        indexProjectFiles(importedId, selected.ref.version, bundle.files),
      );
      const stageId = randomUUID();
      const documents = new PgDocumentStore<
        import('@/lib/types/stage').Scene,
        import('@/lib/types/stage').Stage
      >(pool, { withTransaction: (fn) => store.transaction(fn), trackAssetReferences: true });
      await documents.saveDocument({
        stage: { id: stageId, name: 'Imported course', createdAt: 1, updatedAt: 1 },
        scenes: [
          {
            id: 'scene',
            stageId,
            type: 'pbl',
            title: 'Project',
            order: 0,
            content: { type: 'pbl', projectV3: projectRef },
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      });
      await claimStageMeta(pool, stageId, principal.ownerId);
      const created = await store.create(
        {
          ownerId: principal.ownerId,
          stageId,
          sceneId: 'scene',
          projectId: importedId,
          version: projectRef.version,
          projectRef,
        },
        startOrchestration(descriptor.definition),
      );
      const originalScene = (await documents.getScene(stageId, 'scene'))!;
      const replacementRef = await installProjectPackage(
        principal.ownerId,
        indexProjectFiles(importedId, selected.ref.version, {
          ...bundle.files,
          'project.json': replacementDescriptor,
          'docs/0.md': 'Replacement course introduction; existing learners must keep their pin.',
        }),
      );
      await documents.putScene(stageId, {
        ...originalScene,
        type: 'pbl',
        content: { type: 'pbl', projectV3: replacementRef },
      });
      // The browser reopens by classroom/scene after every refresh, without a study id.
      const reopened = await openStudy(principal, stageId, 'scene');
      expect(reopened.id).toBe(created.id);
      expect(reopened.project_reference).toEqual(projectRef);
      expect(reopened.project?.coursePackage?.descriptor.id).toBe(importedId);
      expect((await learningView(principal, reopened.id, { passive: true })).roleVoices).toEqual(
        java ? undefined : { mentor: mentorVoice, coder: coderVoice },
      );
      // Someone else with the link starts a study of their own.
      const other = await openStudy({ ...principal, ownerId: 'foreign-owner' }, stageId, 'scene');
      expect(other.id).not.toBe(created.id);
      await documents.deleteScene(stageId, 'scene');
      expect((await openStudy(principal, stageId, 'scene')).id).toBe(created.id);
      const lookup = vi.spyOn(catalog, 'installedProject');
      onTestFinished(() => lookup.mockRestore());
      const reloaded = await new LearningStore(pool).get(created.id, principal.ownerId);
      expect(reloaded.project_reference).toEqual(projectRef);
      expect(reloaded.project?.coursePackage?.descriptor.id).toBe(importedId);
      expect(reloaded.project?.files).toEqual(selected.files);
      const send = async (type: string, payload: Record<string, unknown> = {}) =>
        commandStudy(principal, created.id, {
          id: randomUUID(),
          revision: (await store.get(created.id, principal.ownerId)).revision,
          type,
          ...payload,
        });
      let oversizedPlanChecked = false;
      let longLearnerMessageChecked = false;
      let longTutorReplyChecked = false;
      let oversizedPlanWriteChecked = false;
      let oversizedPlanSaveChecked = false;
      await send('prepare');
      const service = await SandboxService.forOwner(principal);
      const environmentId = (await store.get(created.id, principal.ownerId)).environment_id!;
      for (const [path, text] of Object.entries(selected.files))
        expect(await service.readText(environmentId, path)).toBe(text);
      expect(await service.listFiles(environmentId)).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ path: 'tests/private.py' })]),
      );
      if (java) {
        vi.stubEnv('OPENMAIC_SECRET_KEY', 'local-secret-'.repeat(4));
        vi.stubEnv('OPENMAIC_PREVIEW_GATEWAY_KEY', 'local-gateway-'.repeat(4));
        vi.stubEnv('OPENMAIC_APP_ORIGIN', 'https://app.example.com');
        vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', 'https://{id}.preview-example.net');
        const row = await store.get(created.id, principal.ownerId);
        const request = {
          studyId: row.id,
          id: randomUUID(),
          environmentId,
          revision: row.revision,
          epoch: await service.workspaceEpoch(environmentId),
          action: 'open',
        };
        const success = { state: 'stopped', commandState: 'exited', exitCode: 0 };
        expect(await applicationRequest(principal, request)).toMatchObject(success);
        const extra = join(mocked.root, environmentId, 'src/Added.java');
        try {
          // A new launch sees the added source. Replaying the same ID retains
          // the earlier command fingerprint instead of rebuilding its arguments.
          await writeFile(extra, 'class Added { invalid Java }');
          expect(await applicationRequest(principal, request)).toMatchObject(success);
          expect(
            await applicationRequest(principal, { ...request, id: randomUUID() }),
          ).toMatchObject({ state: 'failed', output: expect.stringContaining('Added.java') });
        } finally {
          await rm(extra, { force: true });
        }
      }
      let evaluations = 0;
      /**
       * What every request of a step is told: the platform's own Skills first, then this
       * package's guidance for the step, complete from the first request on.
       */
      const assertStepPrompt = (system: string | undefined, key: string) => {
        const row = descriptor.teaching.find((binding) => binding.stage === key)!;
        const stage = descriptor.definition.milestones
          .flatMap((milestone) =>
            milestone.stages.map((item, index) => ({ item, key: `${milestone.id}:${index}` })),
          )
          .find((item) => item.key === key)!.item;
        const platform = baseSkill('pbl-tutor');
        const step = baseSkill(stepSkill(stage, false));
        const guidance = [
          `PACKAGED SKILL ${key}`,
          ...row.sections.map((section) => bundle.files[section.path]!),
        ];
        const order = [platform, `PACKAGED REFERENCE ${key}`, step, ...guidance].map((text) =>
          system!.indexOf(text),
        );
        expect(order.every((index) => index >= 0)).toBe(true);
        expect(order).toEqual([...order].sort((left, right) => left - right));
        for (const other of descriptor.teaching)
          if (other.stage !== key) {
            expect(system).not.toContain(`PACKAGED SKILL ${other.stage}`);
            expect(system).not.toContain(`PACKAGED REFERENCE ${other.stage}`);
          }
        for (const retired of RETIRED_PROGRESS_TOOLS) expect(system).not.toContain(retired);
      };
      while ((await store.get(created.id, principal.ownerId)).state.status !== 'completed') {
        const row = await store.get(created.id, principal.ownerId),
          stage = stageFor(row),
          key = stageKey(row);
        const milestone = descriptor.definition.milestones[row.state.position.milestoneIndex]!;
        if (stage.kind === 'mentor_say' || stage.kind === 'produce') {
          if (stage.kind === 'produce' && stage.writes === 'plan' && !oversizedPlanSaveChecked) {
            const original = await service.readText(environmentId, 'PLAN.md');
            await expect(
              send('save', {
                path: 'PLAN.md',
                text: original + '\n' + 'Learner plan '.repeat(4000),
                expectedHash: digest(original),
              }),
            ).resolves.toBeDefined();
            const expanded = await service.readText(environmentId, 'PLAN.md');
            expect(expanded).toContain('Learner plan '.repeat(4000));
            await send('save', { path: 'PLAN.md', text: original, expectedHash: digest(expanded) });
            oversizedPlanSaveChecked = true;
          }
          const { sessionId } = (await send('begin')) as { sessionId: string };
          if (!oversizedPlanChecked && 'reads' in stage && stage.reads.includes('plan')) {
            // A long plan on disk reaches the role whole, before any model request is made.
            const probe = await agents.claimNextSession('package-probe', process.pid, {
              sessionId,
              leaseTtlMs: 30000,
              maxAttempts: 5,
            });
            const path = join(mocked.root, environmentId, 'PLAN.md');
            const original = await readFile(path, 'utf8');
            const calls = mocked.modelCalls;
            try {
              await writeFile(path, 'Learner plan '.repeat(4000));
              const expanded = await teachingRunnerConfig({
                sessionId,
                ownerId: principal.ownerId,
                workerId: 'package-probe',
                attempt: probe!.attempt,
                signal: new AbortController().signal,
              });
              expect(expanded.systemPrompt).toContain('Learner plan '.repeat(4000));
              if (stage.kind === 'produce' && stage.writes === 'plan')
                assertInitialPlanPreload(
                  expanded,
                  'System stage entry',
                  'Learner plan '.repeat(4000),
                );
              expect(mocked.modelCalls).toBe(calls);
              oversizedPlanChecked = true;
            } finally {
              await writeFile(path, original);
              await agents.releaseLease(sessionId, 'package-probe');
            }
          }
          const responses: ModelFrames[] = [];
          if (stage.kind === 'produce') {
            const path =
              stage.writes === 'plan' ? 'PLAN.md' : java ? 'src/Greeting.java' : 'src/greeting.py';
            const original = await service.readText(environmentId, path);
            responses.push(readResponse(path));
            if (stage.writes === 'plan' && !oversizedPlanWriteChecked) {
              // The planner may save a plan far longer than a prompt excerpt, and take it back.
              const oversized = original + '\n' + 'Learner plan '.repeat(4000);
              responses.push(
                toolResponse([
                  {
                    name: 'write_file',
                    input: { path, text: oversized, expectedHash: digest(original) },
                  },
                ]),
                toolResponse([
                  {
                    name: 'write_file',
                    input: { path, text: original, expectedHash: digest(oversized) },
                  },
                ]),
              );
            }
            responses.push(
              toolResponse([
                {
                  name: 'write_file',
                  input: {
                    path,
                    text:
                      stage.writes === 'plan'
                        ? original +
                          `\n## ${milestone.title}\nImplement and review the current task.\n`
                        : // The second milestone must leave the coding step with new work:
                          // the same behaviour, written with a named intermediate value.
                          java
                          ? row.state.position.milestoneIndex
                            ? 'public class Greeting { public static String greet(String name) { String cleaned = name.trim(); return "Hello, " + cleaned + "!"; } public static void main(String[] args) { System.out.println(greet(args[0])); } }'
                            : 'public class Greeting { public static String greet(String name) { return "Hello, " + name.trim() + "!"; } public static void main(String[] args) { System.out.println(greet(args[0])); } }'
                          : row.state.position.milestoneIndex
                            ? 'def greet(name):\n    cleaned = name.strip()\n    return f"Hello, {cleaned}!"\n'
                            : 'def greet(name):\n    return f"Hello, {name.strip()}!"\n',
                    expectedHash: digest(original),
                  },
                },
              ]),
              ...(stage.compileBeforeReview
                ? [
                    toolResponse([{ name: 'run_build', input: {} }]),
                    toolResponse([{ name: 'collect_build', input: {} }]),
                  ]
                : []),
            );
          }
          const reply = !longTutorReplyChecked
            ? 'Explain this section. '.repeat(250)
            : `Here is ${key}.`;
          responses.push(textResponse(reply));
          const opened = await runTurn(sessionId, responses);
          expect(opened.session.status, opened.session.error).toBe('succeeded');
          expect(opened.unused).toBe(0);
          expect(opened.requests).toHaveLength(responses.length);
          for (const system of opened.systems) assertStepPrompt(system, key);
          for (const request of opened.requests)
            expect(requestHostState(request)).not.toContain('PACKAGED');
          for (const tools of opened.tools)
            for (const retired of RETIRED_PROGRESS_TOOLS) expect(tools).not.toContain(retired);
          if (responses.length > 3 && stage.kind === 'produce' && stage.writes === 'plan') {
            const writes = (await evidenceOf(created.id, 'file-edit')).filter(
              (entry) => entry.actor === 'planner' && entry.milestone_id === milestone.id,
            );
            expect(writes.map((entry) => (entry.detail.text as string).length)).toEqual([
              expect.any(Number),
              expect.any(Number),
              expect.any(Number),
            ]);
            expect(writes[0]!.detail.text).toContain('Learner plan '.repeat(4000));
            oversizedPlanWriteChecked = true;
          }
          if (!longTutorReplyChecked) {
            // A long reply is stored and shown whole.
            expect((await storedReplies(sessionId)).at(-1)).toBe(reply);
            expect((await learningView(principal, created.id)).messages.at(-1)).toEqual({
              role: 'assistant',
              text: reply,
            });
            longTutorReplyChecked = true;
          }
          if (!longLearnerMessageChecked) {
            const longMessage = 'My explanation of this course section. '.repeat(1500);
            const answered = await runTurn(
              ((await send('chat', { text: longMessage })) as { sessionId: string }).sessionId,
              [textResponse('Thank you for explaining it so fully.')],
            );
            expect(answered.session.status, answered.session.error).toBe('succeeded');
            // The learner's words are a message, never part of the instructions.
            expect(answered.systems[0]).not.toContain(longMessage);
            assertStepPrompt(answered.systems[0], key);
            expect(retainedRequestMessages(answered.requests[0]!).at(-1)).toEqual({
              role: 'user',
              content: longMessage,
            });
            longLearnerMessageChecked = true;
          }
          expect((await learningView(principal, created.id)).actions).toContain('next');
          await send('next');
        } else if (stage.kind === 'dialogue') {
          const discussed = await runTurn(
            ((await send('begin')) as { sessionId: string }).sessionId,
            [textResponse('These are the choices this milestone asks you to make.')],
          );
          expect(discussed.session.status, discussed.session.error).toBe('succeeded');
          assertStepPrompt(discussed.systems[0], key);
          for (const decisionId of milestone.decisions) {
            const decision = descriptor.definition.decisions.find(
              (item) => item.id === decisionId,
            )!;
            await send('decide', { decisionId, chosen: decision.options[0].id });
          }
          await send('next');
        } else if (stage.kind === 'check' && stage.checker === 'tests') {
          await send('evaluate');
          await send('collect');
          const tested = (await store.get(created.id, principal.ownerId)).state.collected[
            milestone.id
          ]!.tests;
          expect(tested?.status).toBe('passed');
          expect(tested?.publicFeedback).toContain('1 / 1 checks passed');
          evaluations++;
          await send('next');
        } else if (stage.kind === 'check' && stage.checker === 'quiz') {
          await send('quiz', { answers: milestone.quiz.map((question) => question.answer) });
          await send('next');
        } else throw new Error(`Unexpected packaged stage: ${stage.kind}`);
      }
      expect(evaluations).toBe(2);
      expect(oversizedPlanChecked).toBe(true);
      expect(longLearnerMessageChecked).toBe(true);
      expect(longTutorReplyChecked).toBe(true);
      expect(oversizedPlanWriteChecked).toBe(true);
      expect(oversizedPlanSaveChecked).toBe(true);
      const finished = await new LearningStore(pool).get(created.id, principal.ownerId);
      expect(finished.project_reference).toEqual(projectRef);
      expect(finished.project?.coursePackage?.bundle.files['tests/private.py']).toBe(
        bundle.files['tests/private.py'],
      );
      expect(lookup).not.toHaveBeenCalled();
    },
    120000,
  );
  describe('study continuity across commands and worker handoff', () => {
    async function discussion() {
      await ensureRuntimeCommandSchema(pool);
      const { id } = await freshStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([id]));
      const row = await store.get(id, principal.ownerId);
      await registerStudyCourse(row.stage_id);
      await enterStep(id, [textResponse('Choose a greeting format.')]);
      const { revision } = await learningView(principal, id);
      const { submitStudyAction } = await import('@/lib/server/pbl-v3/study-service');
      const submit = (command: { type: string; id: string; chosen?: string }) =>
        submitStudyAction(principal, id, { ...command, revision });
      const decision = {
        id: randomUUID(),
        type: 'decide',
        decisionId: 'format',
        chosen: 'format',
        rationale: 'Readable.',
      };
      return { id, submit, decision, revision };
    }

    it('refuses a previously rejected next after the decision changes progress', async () => {
      const { id, submit, decision, revision } = await discussion();
      const next = { id: randomUUID(), type: 'next' };
      await expect(submit(next)).rejects.toMatchObject({ status: 409 });
      const row = await store.get(id, principal.ownerId);
      const recorded = await pool.query(
        'SELECT 1 FROM pbl_v3_commands WHERE study_id=$1 AND id=$2',
        [id, next.id],
      );
      expect(recorded.rows).toHaveLength(0);
      await submit(decision);
      const updated = await learningView(principal, id);
      expect(updated.revision).toBeGreaterThan(revision);
      await expect(submit({ ...next, id: randomUUID() })).rejects.toMatchObject({
        reason: 'PROGRESS_CHANGED',
      });
      await expect(submit(next)).rejects.toMatchObject({ reason: 'PROGRESS_CHANGED' });
      // Older servers could leave a row behind before validating the action.
      await pool.query(
        'INSERT INTO pbl_v3_commands(study_id,id,hash,result,stage_key) VALUES($1,$2,$3,NULL,$4)',
        [id, next.id, hashRequest({ ...next, revision }), stageKey(row)],
      );
      await expect(submit(next)).rejects.toMatchObject({ reason: 'PROGRESS_CHANGED' });
      expect(await learningView(principal, id)).toMatchObject({
        revision: updated.revision,
        busy: false,
        state: { position: updated.state.position },
      });
    });

    it('lets a learner correct a refused decision with the unused key', async () => {
      const { submit, decision } = await discussion();
      await expect(submit({ ...decision, chosen: 'nonexistent' })).rejects.toMatchObject({
        status: 400,
      });
      await expect(submit(decision)).resolves.toMatchObject({ receipt: { duplicate: false } });
      await expect(submit(decision)).resolves.toMatchObject({ receipt: { duplicate: true } });
    });

    it('replays the alreadyStarted result of an accepted no-op', async () => {
      const { submit } = await discussion();
      const begin = { id: randomUUID(), type: 'begin' };
      const first = await submit(begin);
      expect(first.result).toEqual({ alreadyStarted: true });
      expect(await submit(begin)).toMatchObject({
        receipt: { ...first.receipt, duplicate: true },
        result: first.result,
      });
    });

    async function share(id: string, durable = false) {
      await ensureRuntimeCommandSchema(pool);
      const row = await store.get(id, principal.ownerId);
      await registerStudyCourse(row.stage_id);
      await pool.query("UPDATE stage_meta SET owner_id='other-author' WHERE stage_id=$1", [
        row.stage_id,
      ]);
      onTestFinished(() => refuseCourseReads());
      refuseCourseReads(
        (ownerId, assurance) =>
          ownerId === principal.ownerId && !durable && assurance !== 'verified',
      );
      const { submitStudyAction } = await import('@/lib/server/pbl-v3/study-service');
      const learner = await LearningStore.open(principal);
      const get = () => learner.get(id, principal.ownerId);
      const submit = async (type: string, fields = {}) =>
        submitStudyAction(principal, id, {
          id: randomUUID(),
          type,
          revision: (await get()).revision,
          ...fields,
        });
      return {
        get,
        submit,
        grantWorkerAccess: () => {
          durable = true;
        },
        revokeWorkerAccess: () => {
          durable = false;
        },
      };
    }

    async function sharedReport() {
      const { id } = await unpreparedStudy();
      await pool.query(
        "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{status}','\"completed\"') WHERE id=$1",
        [id],
      );
      mocked.reportAnalysis.mockReset().mockResolvedValue({ findings: [], omitted: false });
      return { id, ...(await share(id)) };
    }

    it('requires worker access for new report analysis but not reads or replays', async () => {
      const { requestLearningReport } = await import('@/lib/server/pbl-v3/report');
      const { id, grantWorkerAccess, revokeWorkerAccess } = await sharedReport();
      const key = randomUUID();
      const submit = (requestId = key) =>
        requestLearningReport(principal, id, requestId, new AbortController().signal);
      const read = async () => (await learningReport(principal, id)).analysis?.status;
      await expect(submit()).rejects.toMatchObject({
        status: 403,
        code: 'PBL_BACKGROUND_ACCESS_REQUIRED',
      });
      expect(await read()).toBe('not_generated');
      expect(mocked.reportAnalysis).not.toHaveBeenCalled();
      grantWorkerAccess();
      expect((await submit()).receipt.duplicate).toBe(false);
      await vi.waitFor(async () => expect(await read()).toBe('ready'));
      revokeWorkerAccess();
      expect(await read()).toBe('ready');
      expect((await submit()).receipt.duplicate).toBe(true);
      expect((await submit(randomUUID())).report?.analysis?.status).toBe('ready');
      expect(mocked.reportAnalysis).toHaveBeenCalledOnce();
    });

    it.each([true, false])(
      'rechecks the shared course before recovering a report (worker access retained %s)',
      async (retained) => {
        const { id, grantWorkerAccess, revokeWorkerAccess } = await sharedReport();
        grantWorkerAccess();
        await generateLearningReport(principal, id, new AbortController().signal, () => {});
        if (!retained) revokeWorkerAccess();
        await pool.query(
          "UPDATE pbl_v3_reports SET updated_at=now()-interval '3 minutes' WHERE study_id=$1",
          [id],
        );
        await recoverLearningReport();
        expect(mocked.reportAnalysis).toHaveBeenCalledTimes(retained ? 1 : 0);
        expect((await learningReport(principal, id)).analysis?.status).toBe(
          retained ? 'ready' : 'failed',
        );
      },
    );

    it('keeps the signed-in subscription and requires a worker grant before accepting an opening', async () => {
      const { id } = await unpreparedStudy(fourStageStudyProject(project));
      onTestFinished(() => releasePreparationFixtures([id]));
      const { get, submit, grantWorkerAccess } = await share(id);
      await submit('prepare');
      expect((await learningView(principal, id)).environment?.ready).toBe(true);
      const { learningFrames } = await import('@/lib/server/pbl-v3/event-stream');
      const controller = new AbortController();
      const stream = learningFrames(principal, id, controller.signal);
      try {
        expect((await stream.next()).value?.frame.type).toBe('snapshot');
      } finally {
        controller.abort();
        await stream.return(undefined);
      }
      const request = { id: randomUUID() };
      await expect(submit('begin', request)).rejects.toMatchObject({
        status: 403,
        code: 'PBL_BACKGROUND_ACCESS_REQUIRED',
      });
      expect(await store.roles(id)).toHaveLength(0);
      grantWorkerAccess();
      const { result, receipt } = await submit('begin', request);
      expect(receipt.duplicate).toBe(false);
      const turn = await runTurn((result as { sessionId: string }).sessionId, [
        textResponse('Choose a greeting format.'),
      ]);
      expect((await get()).id).toBe(id);
      expect(turn.session.status).toBe('succeeded');
    });

    it('reads shared reports as the learner and checks worker access only for a new analysis', async () => {
      const { id } = await unpreparedStudy();
      await pool.query(
        "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{status}','\"completed\"') WHERE id=$1",
        [id],
      );
      const { grantWorkerAccess, revokeWorkerAccess } = await share(id);
      mocked.reportAnalysis.mockReset().mockResolvedValue({ findings: [], omitted: false });
      const schedule = vi.fn<(work: () => Promise<void>) => void>();
      const submit = () =>
        generateLearningReport(principal, id, new AbortController().signal, schedule);
      const read = async () => (await learningReport(principal, id)).analysis?.status;

      expect(await read()).toBe('not_generated');
      await expect(submit()).rejects.toMatchObject({
        status: 403,
        code: 'PBL_BACKGROUND_ACCESS_REQUIRED',
      });
      expect(schedule).not.toHaveBeenCalled();
      expect(await read()).toBe('not_generated');

      grantWorkerAccess();
      expect((await submit()).analysis?.status).toBe('generating');
      await schedule.mock.calls[0]![0]();
      revokeWorkerAccess();
      expect(await read()).toBe('ready');
      expect((await submit()).analysis?.status).toBe('ready');
      expect(schedule).toHaveBeenCalledOnce();
      expect(mocked.reportAnalysis).toHaveBeenCalledOnce();
    });

    it('rejects a test before dispatch without a worker grant, then collects it while authorized', async () => {
      const { id } = await freshStudy();
      onTestFinished(() => releasePreparationFixtures([id]));
      await advanceTo(id, 4);
      const { get, submit, grantWorkerAccess } = await share(id);
      const request = { id: randomUUID() };
      await expect(submit('evaluate', request)).rejects.toMatchObject({
        status: 403,
        code: 'PBL_BACKGROUND_ACCESS_REQUIRED',
      });
      expect((await get()).evaluation).toBeNull();
      grantWorkerAccess();
      await expect(submit('evaluate', request)).resolves.toMatchObject({
        result: { state: 'exited' },
      });
      await maintainStudy(store, id, principal.ownerId);
      await maintainStudy(store, id, principal.ownerId);
      expect(await get()).toMatchObject({
        evaluation: null,
        state: { collected: { greeting: { tests: { status: 'passed' } } } },
      });
    });

    it.each([false, true])(
      'restores the last saved edit after idle release (stored identity allowed %s)',
      async (durable) => {
        const { id, send } = await freshStudy();
        onTestFinished(() => releasePreparationFixtures([id]));
        await advanceTo(id, 3);
        await enterStep(id, [
          toolResponse([await writeCall(id, 'greeting.py', GREETING_CODE)]),
          textResponse('Code prepared.'),
        ]);
        await send('checkpoint');
        const { get, submit } = await share(id, durable);
        const service = await SandboxService.forOwner(principal);
        const env = (await get()).environment_id!;
        const text = await service.readText(env, 'greeting.py');
        const edited = text + '\n# learner edit\n';
        await submit('save', { path: 'greeting.py', text: edited, expectedHash: digest(text) });
        expect(await service.readText(env, 'greeting.py')).toBe(edited);
        await ageStudy(id);
        await maintainStudy(store, id, principal.ownerId);
        expect((await service.get(env)).state).toBe('destroyed');
        if (!durable)
          await expect(store.get(id, principal.ownerId)).rejects.toMatchObject({ status: 404 });
        await submit('prepare');
        expect(await service.readText((await get()).environment_id!, 'greeting.py')).toBe(edited);
      },
    );
  });

  it('queues the confirmed next opening once before the client reconnects', async () => {
    const { submitStudyAction } = await import('@/lib/server/pbl-v3/study-service');
    await ensureRuntimeCommandSchema(pool);
    const { id } = await freshTeachingStudy();
    releaseStudyEnvironments(id);
    const before = await store.get(id, principal.ownerId);
    await registerStudyCourse(before.stage_id);
    const request = {
      type: 'next',
      id: randomUUID(),
      revision: before.revision,
      uiLocale: 'en-US',
    };
    const submit = () => submitStudyAction(principal, id, request);
    const { receipt } = await submit();
    expect((await submit()).receipt).toEqual({ ...receipt, duplicate: true });
    const next = await store.get(id, principal.ownerId);
    expect(next.state.position.stageIndex).toBe(before.state.position.stageIndex + 1);
    const pending = await pool.query(
      `SELECT e.data FROM pbl_v3_roles r JOIN agent_sessions a ON a.id=r.session_id
       JOIN agent_session_events e ON e.session_id=a.id
       WHERE r.study_id=$1 AND a.status='queued' AND e.type='user_message'
       AND e.data->>'pblOpening'='true' AND e.seq > COALESCE(a.delivered_user_message_seq,0)`,
      [id],
    );
    expect(pending.rows).toHaveLength(1);
    expect(pending.rows[0].data.pblUiLocale).toBe('en-US');
  });

  it('releases an idle shared workspace after access is withdrawn without changing the study', async () => {
    const { id } = await freshStudy();
    const row = await store.get(id, principal.ownerId);
    await registerStudyCourse(row.stage_id);
    await pool.query(
      "UPDATE stage_meta SET owner_id='other-author', deleted_at=now() WHERE stage_id=$1",
      [row.stage_id],
    );
    await expect(store.get(id, principal.ownerId)).rejects.toMatchObject({ code: 'PBL_NOT_FOUND' });
    await ageStudy(id);
    await maintainStudy(store, id, principal.ownerId);
    const service = await SandboxService.forOwner(principal);
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'destroyed' });
    const saved = await pool.query('SELECT state,revision FROM pbl_v3_studies WHERE id=$1', [id]);
    expect(saved.rows[0]).toEqual({ state: row.state, revision: row.revision });
  });

  // Beyond the idle timeout and its retention grace, independent of the configured defaults.
  async function ageStudy(id: string) {
    await pool.query(
      "UPDATE pbl_v3_studies SET last_used_at=now()-($2::double precision*interval '1 millisecond') WHERE id=$1",
      [id, pblIdleTimeoutMs() + pblArchiveFailureGraceMs()],
    );
  }

  async function packagedStudyForDeletion() {
    const bundle = structuredClone(deletionPackageFixture);
    const descriptor: ProjectDescriptor = JSON.parse(bundle.files['project.json']);
    descriptor.id = descriptor.definition.id = `deleted-course-${randomUUID()}`;
    bundle.files['project.json'] = JSON.stringify(descriptor);
    const ref = await installProjectPackage(
      principal.ownerId,
      indexProjectFiles(descriptor.id, descriptor.version, bundle.files),
    );
    const stageId = randomUUID();
    const documents = createOwnerBoundDocumentStore<
      import('@/lib/types/stage').Scene,
      import('@/lib/types/stage').Stage
    >({
      pool,
      ownerId: principal.ownerId,
      validateScene: validateAppScene,
      validateStage: validateAppStage,
    });
    await documents.saveDocument({
      stage: { id: stageId, name: 'Deleted course', createdAt: 1, updatedAt: 1 },
      scenes: [
        {
          id: 'project',
          stageId,
          type: 'pbl',
          title: 'Project',
          order: 0,
          content: { type: 'pbl', projectV3: ref },
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    const created = await store.create(
      {
        ownerId: principal.ownerId,
        stageId,
        sceneId: 'project',
        projectId: ref.id,
        version: ref.version,
        projectRef: ref,
      },
      startOrchestration(descriptor.definition),
    );
    onTestFinished(() => releasePreparationFixtures([created.id]));
    await commandStudy(principal, created.id, {
      id: randomUUID(),
      revision: created.revision,
      type: 'prepare',
    });
    await commandStudy(principal, created.id, {
      id: randomUUID(),
      revision: (await store.get(created.id, principal.ownerId)).revision,
      type: 'checkpoint',
    });
    return { row: await store.get(created.id, principal.ownerId), documents, ref };
  }

  it('keeps a deleted built-in sandbox leased while a command is still protected', async () => {
    const priorLifetime = mocked.lifetimeMs;
    mocked.lifetimeMs = 60_000;
    onTestFinished(() => {
      mocked.lifetimeMs = priorLifetime;
    });
    const fresh = await freshStudy();
    onTestFinished(() => releasePreparationFixtures([fresh.id]));
    const row = await store.get(fresh.id, principal.ownerId);
    const environmentId = row.environment_id!;
    const documents = createOwnerBoundDocumentStore<
      import('@/lib/types/stage').Scene,
      import('@/lib/types/stage').Stage
    >({
      pool,
      ownerId: principal.ownerId,
      validateScene: validateAppScene,
      validateStage: validateAppStage,
    });
    await documents.saveDocument({
      stage: { id: row.stage_id, name: 'Deleted built-in course', createdAt: 1, updatedAt: 1 },
      scenes: [
        {
          id: row.scene_id,
          stageId: row.stage_id,
          type: 'pbl',
          title: 'Project',
          order: 0,
          content: { type: 'pbl', projectV3: project.ref },
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    const commandId = randomUUID();
    const running = { id: commandId, state: 'running', stdout: '', stderr: '', exitCode: null };
    await writeFile(
      join(mocked.root, environmentId, `.command-${commandId}`),
      JSON.stringify(running),
    );
    await pool.query(
      `INSERT INTO sandbox_commands(environment_id,id,request_fingerprint,result_json)
       VALUES($1,$2,'fixture',$3)`,
      [environmentId, commandId, JSON.stringify(running)],
    );
    // A command admitted near the previous renewal still needs the next maintenance
    // pass to extend a short provider lease, even though learner inactivity is longer.
    let elapsed = 25_000,
      expiresAt = 40_000;
    const originalInspect = E2BCompatibleSandboxProvider.prototype.inspect;
    const inspect = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'inspect')
      .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
        if (args[0] === environmentId && elapsed >= expiresAt) return null;
        return originalInspect.apply(this, args);
      });
    const originalRenew = E2BCompatibleSandboxProvider.prototype.renew;
    const renew = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'renew')
      .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
        await originalRenew.apply(this, args);
        if (args[0] === environmentId) expiresAt = Math.max(expiresAt, elapsed + args[2]);
      });
    onTestFinished(() => {
      inspect.mockRestore();
      renew.mockRestore();
    });
    await documents.deleteDocument(row.stage_id);
    await maintainStudy(store, row.id, principal.ownerId);
    elapsed = 45_000;
    expect(
      await (await SandboxService.forOwner(principal)).reconcile(environmentId, false),
    ).toMatchObject({ state: 'running' });
  });

  it('reclaims a deleted packaged course with an admitted evaluation without collecting it', async () => {
    const { row, documents } = await packagedStudyForDeletion();
    row.state.position.stageIndex = 4;
    row.state.milestones[0]!.stageIndex = 4;
    const testing = await store.transaction((db) =>
      store.commit(db, row, { state: row.state, events: [] }),
    );
    await commandStudy(principal, row.id, {
      id: randomUUID(),
      revision: testing.revision,
      type: 'evaluate',
    });
    const admitted = await store.get(row.id, principal.ownerId);
    expect(admitted.evaluation).not.toBeNull();
    const service = await SandboxService.forOwner(principal);
    const checkpoint = await service.checkpoint(row.environment_id!);
    await documents.deleteDocument(row.stage_id);
    await ageStudy(row.id);
    await maintainLearningEnvironments();
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'destroyed' });
    const retired = (await pool.query('SELECT * FROM pbl_v3_studies WHERE id=$1', [row.id]))
      .rows[0];
    expect(retired.evaluation).toEqual(admitted.evaluation);
    expect(retired.state).toEqual(admitted.state);
    expect(retired.revision).toBe(admitted.revision);
    expect(await service.checkpoint(row.environment_id!)).toEqual(checkpoint);
  });

  it.each(['retained', 'withdrawn', 'removed'] as const)(
    'reclaims deleted packaged-course sandboxes with package references %s',
    async (references) => {
      const { row, documents, ref } = await packagedStudyForDeletion();
      const environmentId = row.environment_id!;
      const service = await SandboxService.forOwner(principal);
      const checkpoint = await service.checkpoint(environmentId);
      expect(checkpoint).not.toBeNull();
      await writeFile(
        join(mocked.root, environmentId, 'unsaved.txt'),
        'After the last checkpoint.',
      );
      await pool.query('UPDATE pbl_v3_studies SET workspace_dirty_at=now() WHERE id=$1', [row.id]);
      if (references === 'retained') {
        // Cover a tombstone even before the course's assets have been withdrawn.
        await pool.query('UPDATE stage_meta SET deleted_at=now() WHERE stage_id=$1', [
          row.stage_id,
        ]);
      } else {
        await documents.deleteDocument(row.stage_id);
        expect(
          (await pool.query('SELECT 1 FROM document_asset_refs WHERE stage_id=$1', [row.stage_id]))
            .rows,
        ).toHaveLength(0);
        if (references === 'removed')
          await pool.query('DELETE FROM asset_entries WHERE id=$1', [ref.assetId]);
      }
      await expect(store.get(row.id, principal.ownerId)).rejects.toMatchObject({
        code: 'PBL_PROJECT_UNAVAILABLE',
      });
      await ageStudy(row.id);
      await maintainLearningEnvironments();
      expect(await service.get(environmentId)).toMatchObject({ state: 'destroyed' });
      expect(mocked.missing.has(environmentId)).toBe(true);
      expect(await service.checkpoint(environmentId)).toEqual(checkpoint);
      const retired = (await pool.query('SELECT * FROM pbl_v3_studies WHERE id=$1', [row.id]))
        .rows[0];
      expect(retired.state).toEqual(row.state);
      expect(retired.revision).toBe(row.revision);
      expect(retired.environment_recovery).toEqual(row.environment_recovery);
      expect(retired.idle_turn_cleanup).toMatchObject({ environmentId, releasing: true });
      const creates = mocked.creates.length;
      await expect(learningView(principal, row.id)).rejects.toMatchObject({
        code: 'PBL_PROJECT_UNAVAILABLE',
      });
      await expect(
        commandStudy(principal, row.id, {
          id: randomUUID(),
          revision: row.revision,
          type: 'prepare',
        }),
      ).rejects.toMatchObject({ code: 'PBL_PROJECT_UNAVAILABLE' });
      await maintainStudy(store, row.id, principal.ownerId);
      expect(mocked.creates).toHaveLength(creates);
    },
  );

  it('protects recent use and active Agent work before reclaiming a deleted course sandbox', async () => {
    const { row, documents } = await packagedStudyForDeletion();
    const queued = (await commandStudy(principal, row.id, {
      id: randomUUID(),
      revision: row.revision,
      type: 'chat',
      text: 'Help me start.',
    })) as { sessionId: string };
    const claim = await agents.claimNextSession('deleted-course-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10_000,
      maxAttempts: 5,
    });
    await documents.deleteDocument(row.stage_id);
    await ageStudy(row.id);
    const service = await SandboxService.forOwner(principal);
    await maintainStudy(store, row.id, principal.ownerId);
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'running' });
    expect((await agents.getSession(queued.sessionId))?.status).toBe('running');
    await agents.finishSession(queued.sessionId, 'deleted-course-worker', {
      status: 'failed',
      expectedAttempt: claim!.attempt,
    });
    await store.recordActivity(row.id, principal.ownerId);
    await maintainStudy(store, row.id, principal.ownerId);
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'running' });
    await ageStudy(row.id);
    await maintainStudy(store, row.id, principal.ownerId);
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'destroyed' });
    expect((await agents.getSession(queued.sessionId))?.status).toBe('failed');
  });

  it('retries a deleted course sandbox deletion by its original identity after a lost acknowledgement', async () => {
    const { row, documents } = await packagedStudyForDeletion();
    await documents.deleteDocument(row.stage_id);
    await ageStudy(row.id);
    const destroy = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'destroy')
      .mockImplementationOnce(async (id) => {
        mocked.missing.add(id);
        throw new Error('Delete acknowledgement lost');
      });
    onTestFinished(() => destroy.mockRestore());
    await maintainStudy(store, row.id, principal.ownerId);
    const service = await SandboxService.forOwner(principal);
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'destroying' });
    await maintainStudy(store, row.id, principal.ownerId);
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'destroyed' });
    expect(destroy.mock.calls).toEqual([
      [row.environment_id, row.environment_id],
      [row.environment_id, row.environment_id],
    ]);
  });

  it('keeps deleted-course cleanup scoped to the study owner and bound environment', async () => {
    const { row, documents } = await packagedStudyForDeletion();
    const other = await freshStudy();
    const otherRow = await store.get(other.id, principal.ownerId);
    await documents.deleteDocument(row.stage_id);
    await ageStudy(row.id);
    await expect(maintainStudy(store, row.id, 'another-owner')).rejects.toMatchObject({
      code: 'PBL_NOT_FOUND',
    });
    await expect(
      maintainStudy(store, row.id, principal.ownerId, otherRow.environment_id!),
    ).rejects.toMatchObject({ code: 'SANDBOX_NOT_FOUND' });
    const service = await SandboxService.forOwner(principal);
    expect(await service.get(otherRow.environment_id!)).toMatchObject({ state: 'running' });
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'running' });
    await maintainStudy(store, row.id, principal.ownerId);
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'destroyed' });
    expect(await service.get(otherRow.environment_id!)).toMatchObject({ state: 'running' });
  });

  it('reclaims a pending replacement after its packaged course is deleted', async () => {
    const { row, documents } = await packagedStudyForDeletion();
    mocked.missing.add(row.environment_id!);
    mocked.loseCreateAck = mocked.hideDiscovery = true;
    try {
      await expect(
        commandStudy(principal, row.id, {
          id: randomUUID(),
          revision: row.revision,
          type: 'prepare',
        }),
      ).rejects.toThrow();
    } finally {
      mocked.loseCreateAck = mocked.hideDiscovery = false;
    }
    const pending = await store.get(row.id, principal.ownerId);
    const replacement = pending.environment_recovery!.requestId;
    expect(replacement).not.toBe(row.environment_id);
    await documents.deleteDocument(row.stage_id);
    await ageStudy(row.id);
    const creates = mocked.creates.length;
    await maintainStudy(store, row.id, principal.ownerId, replacement);
    const service = await SandboxService.forOwner(principal);
    expect(await service.get(replacement)).toMatchObject({ state: 'destroyed' });
    expect(mocked.creates).toHaveLength(creates);
    expect(
      (await pool.query('SELECT environment_id FROM pbl_v3_studies WHERE id=$1', [row.id])).rows[0]
        .environment_id,
    ).toBe(row.environment_id);
  });

  it('waits for a live workbench command before releasing a deleted course sandbox', async () => {
    const previousIdle = process.env.OPENMAIC_PBL_IDLE_TIMEOUT_MS;
    vi.stubEnv('OPENMAIC_PBL_IDLE_TIMEOUT_MS', '60000');
    onTestFinished(() => {
      vi.stubEnv('OPENMAIC_PBL_IDLE_TIMEOUT_MS', previousIdle);
    });
    const { row, documents } = await packagedStudyForDeletion();
    const commandId = randomUUID();
    const result = { id: commandId, state: 'running', stdout: '', stderr: '', exitCode: null };
    const commandPath = join(mocked.root, row.environment_id!, `.command-${commandId}`);
    await writeFile(commandPath, JSON.stringify(result));
    await pool.query(
      `INSERT INTO sandbox_commands(environment_id,id,request_fingerprint,result_json,created_at)
       VALUES($1,$2,'fixture',$3,now()-interval '61 seconds')`,
      [row.environment_id, commandId, JSON.stringify(result)],
    );
    await documents.deleteDocument(row.stage_id);
    await pool.query(
      "UPDATE pbl_v3_studies SET last_used_at=now()-interval '61 seconds' WHERE id=$1",
      [row.id],
    );
    const service = await SandboxService.forOwner(principal);
    await maintainStudy(store, row.id, principal.ownerId);
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'running' });
    await writeFile(commandPath, JSON.stringify({ ...result, state: 'exited', exitCode: 0 }));
    await maintainStudy(store, row.id, principal.ownerId);
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'destroyed' });
  });

  it('bounds retention for an unacknowledged application on a deleted course', async () => {
    const { row, documents } = await packagedStudyForDeletion();
    const service = await SandboxService.forOwner(principal);
    const environmentId = row.environment_id!;
    const scope = {
      ownerId: principal.ownerId,
      workspaceId: learningWorkspaceId(row.id),
      environmentIds: () => [environmentId],
      operations: ['preview', 'command'] as const,
    };
    const commandId = randomUUID();
    const start = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'startCommand');
    onTestFinished(() => start.mockRestore());
    const dispatch = await withLearningWorkspaceAccess(scope, () =>
      service.prepareApplicationCommand(environmentId, { requestId: commandId, command: ':' }, 0),
    );
    await documents.deleteDocument(row.stage_id);
    await ageStudy(row.id);
    await maintainStudy(store, row.id, principal.ownerId);
    expect(await service.get(environmentId)).toMatchObject({ state: 'running' });
    await expireArchiveGrace(row.id);
    await maintainStudy(store, row.id, principal.ownerId);
    expect(await service.get(environmentId)).toMatchObject({ state: 'destroyed' });
    await expect(withLearningWorkspaceAccess(scope, dispatch)).rejects.toMatchObject({
      code: 'SANDBOX_CONFLICT',
    });
    expect(await service.command(environmentId, commandId)).toMatchObject({ state: 'cancelled' });
    expect(start).not.toHaveBeenCalled();
  });

  it('gives terminal cleanup a fresh grace after execution settles on a deleted course', async () => {
    const { row, documents } = await packagedStudyForDeletion();
    row.state.position.stageIndex = 3;
    row.state.milestones[0]!.stageIndex = 3;
    const editing = await store.transaction((db) =>
      store.commit(db, row, { state: row.state, events: [] }),
    );
    const service = await SandboxService.forOwner(principal);
    const environmentId = row.environment_id!;
    const terminal = (await workbenchCommand(principal, row.id, {
      id: randomUUID(),
      revision: editing.revision,
      environmentId,
      epoch: await service.workspaceEpoch(environmentId),
      action: 'terminal',
    })) as { id: string; state: string };
    expect(terminal.state).toBe('running');
    onTestFinished(() => {
      mocked.terminals.delete(terminal.id);
    });
    await ageStudy(row.id);
    const idle = await store.get(row.id, principal.ownerId);
    await store.recordCheckpointFailure(idle, {
      environmentId,
      reason: 'execution-unsettled',
      stage: 'execution',
      retryable: true,
      firstIdleFailureAt: new Date(Date.now() - pblArchiveFailureGraceMs() - 60_000).toISOString(),
      dirtyAt: idle.workspace_dirty_at?.toISOString() ?? null,
    });
    await documents.deleteDocument(row.stage_id);
    const close = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'closeTerminal')
      .mockRejectedValueOnce(new Error('Close acknowledgement lost'));
    onTestFinished(() => close.mockRestore());
    await maintainStudy(store, row.id, principal.ownerId);
    expect(await service.get(environmentId)).toMatchObject({ state: 'running' });
    const failure = (
      await pool.query('SELECT checkpoint_failure FROM pbl_v3_studies WHERE id=$1', [row.id])
    ).rows[0].checkpoint_failure;
    expect(failure).toMatchObject({ stage: 'terminal', reason: 'execution-unsettled' });
    expect(Date.parse(failure.firstIdleFailureAt)).toBeGreaterThan(
      Date.now() - pblArchiveFailureGraceMs(),
    );
    await maintainStudy(store, row.id, principal.ownerId);
    expect(await service.get(environmentId)).toMatchObject({ state: 'destroyed' });
    expect(close).toHaveBeenCalledTimes(2);
  });
  // Explicit lifecycle-release intent fixture. Healthy inactivity never creates this intent.
  async function stageExplicitCleanup(id: string, expired = false) {
    await pool.query(
      `UPDATE pbl_v3_studies SET
      last_used_at=clock_timestamp()-($2::double precision*interval '1 millisecond'),
      idle_turn_cleanup=jsonb_build_object('environmentId',environment_id,
        'idleAt',clock_timestamp()::text,
        'releaseAt',(clock_timestamp()+($3::double precision*interval '1 millisecond'))::text)
      WHERE id=$1`,
      [id, pblIdleTimeoutMs() + 30_000, expired ? -60_000 : 300_000],
    );
  }

  it.each(['evaluate', 'compile'] as const)(
    'clears a %s execution whose start failed before command reservation',
    async (type) => {
      const fresh = await freshStudy(
        installedProject({ id: 'greeting-python-lab', version: '1.1.0' }),
      );
      const row = await store.get(fresh.id, principal.ownerId);
      row.state.position.stageIndex = type === 'compile' ? 3 : 4;
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      const reserve = vi
        .spyOn(SandboxStore.prototype, 'reserveCommand')
        .mockRejectedValueOnce(new SandboxError('SANDBOX_BUSY', 429, 'busy'));
      try {
        await expect(fresh.send(type)).rejects.toMatchObject({ code: 'SANDBOX_BUSY' });
        const pending = await store.get(fresh.id, principal.ownerId);
        expect(pending.evaluation).not.toBeNull();
        await fresh.send('collect');
        expect((await store.get(fresh.id, principal.ownerId)).evaluation).toBeNull();
        expect((await workbenchView(principal, fresh.id)).canEdit).toBe(true);
      } finally {
        reserve.mockRestore();
      }
    },
  );

  it('bounds repeated idle execution collection failures without renewing forever', async () => {
    const fresh = await freshStudy();
    const row = await store.get(fresh.id, principal.ownerId),
      commandId = randomUUID();
    row.evaluation = {
      id: commandId,
      fingerprint: 'fixture',
      stageKey: stageKey(row),
      startedAt: new Date().toISOString(),
    };
    await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    await pool.query(
      `INSERT INTO sandbox_commands(environment_id,id,request_fingerprint,result_json,updated_at)
      VALUES($1,$2,'fixture',$3,now()-interval '20 minutes')`,
      [
        row.environment_id,
        commandId,
        JSON.stringify({
          id: commandId,
          state: 'exited',
          exitCode: 0,
          stdout: '',
          stderr: '',
          truncated: false,
        }),
      ],
    );
    await ageStudy(fresh.id);
    const command = vi
      .spyOn(SandboxService.prototype, 'command')
      .mockRejectedValue(new Error('collection unavailable'));
    try {
      await maintainStudy(store, fresh.id, principal.ownerId);
      const first = (await store.get(fresh.id, principal.ownerId)).checkpoint_failure
        ?.firstIdleFailureAt;
      expect(first).toBeTruthy();
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(
        (await store.get(fresh.id, principal.ownerId)).checkpoint_failure?.firstIdleFailureAt,
      ).toBe(first);
      await expireArchiveGrace(fresh.id);
      const renewals = mocked.renewals.length;
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(mocked.renewals).toHaveLength(renewals);
      expect(
        await (await SandboxService.forOwner(principal)).get(row.environment_id!),
      ).toMatchObject({ state: 'destroyed' });
      expect((await store.get(fresh.id, principal.ownerId)).archive_discard).toBeTruthy();
    } finally {
      command.mockRestore();
    }
  });

  it.each(['activity', 'edit', 'command', 'application'] as const)(
    'keeps %s available during periodic upload and fences changed generations',
    async (action) => {
      const fresh = await freshStudy();
      await fresh.send('checkpoint');
      const row = await store.get(fresh.id, principal.ownerId);
      row.state.position.stageIndex = 3;
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      await pool.query(
        "UPDATE pbl_v3_studies SET workspace_dirty_at=now()-interval '2 minutes' WHERE id=$1",
        [fresh.id],
      );
      let release!: () => void, entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const original = E2BCompatibleSandboxProvider.prototype.exportWorkspace;
      const archive = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace')
        .mockImplementation(async function* (this: E2BCompatibleSandboxProvider, ...args) {
          const chunks = [];
          for await (const chunk of original.apply(this, args)) chunks.push(chunk);
          entered();
          await gate;
          yield* chunks;
        });
      const maintaining = maintainStudy(store, fresh.id, principal.ownerId);
      try {
        await ready;
        await store.waitForExclusive(fresh.id, () =>
          store.recordActivity(fresh.id, principal.ownerId),
        );
        if (action === 'edit') {
          const before = await store.get(fresh.id, principal.ownerId);
          const text = await readFile(
            join(mocked.root, row.environment_id!, 'greeting.py'),
            'utf8',
          );
          await commandStudy(principal, fresh.id, {
            id: randomUUID(),
            revision: before.revision,
            type: 'save',
            path: 'greeting.py',
            expectedHash: digest(text),
            text: text + '\n# concurrent editor save\n',
          });
        } else if (action === 'application') {
          // This writer finishes before archive publication, so the live-command guard alone cannot catch it.
          await store.waitForExclusive(fresh.id, async () => {
            const current = await store.get(fresh.id, principal.ownerId);
            const revision = current.revision;
            const evidence = structuredClone(current.state);
            const dirty = current.workspace_dirty_at!.getTime();
            await store.markWorkspaceWriter(current);
            await store.markWorkspaceWriter(current);
            const updated = await store.get(fresh.id, principal.ownerId);
            expect(updated.workspace_dirty_at!.getTime()).toBeGreaterThan(dirty);
            expect(updated.revision).toBe(revision);
            expect(updated.state).toEqual(evidence);
            const path = join(mocked.root, row.environment_id!, 'greeting.py');
            await writeFile(
              path,
              (await readFile(path, 'utf8')) + '\n# saved by a short-lived application\n',
            );
            await pool.query(
              "INSERT INTO sandbox_commands(environment_id,id,request_fingerprint,purpose,result_json) VALUES($1,$2,'fixture','application',$3)",
              [row.environment_id, randomUUID(), JSON.stringify({ state: 'exited', exitCode: 0 })],
            );
          });
        } else if (action === 'command')
          await pool.query(
            "INSERT INTO sandbox_commands(environment_id,id,request_fingerprint) VALUES($1,$2,'fixture')",
            [row.environment_id, randomUUID()],
          );
        else {
          await maintainStudy(new LearningStore(pool), fresh.id, principal.ownerId);
          expect(archive).toHaveBeenCalledTimes(1);
        }
        release();
        await maintaining;
        expect(
          (await (await SandboxService.forOwner(principal)).checkpoint(row.environment_id!))
            ?.revision,
        ).toBe(action === 'activity' ? 2 : 1);
        expect((await store.get(fresh.id, principal.ownerId)).workspace_dirty_at === null).toBe(
          action === 'activity',
        );
        if (action === 'application') {
          archive.mockRestore();
          await fresh.send('checkpoint');
          mocked.missing.add(row.environment_id!);
          await learningView(principal, fresh.id);
          await fresh.send('prepare');
          const recovered = await store.get(fresh.id, principal.ownerId);
          expect(recovered.environment_id).not.toBe(row.environment_id);
          expect(
            await (
              await SandboxService.forOwner(principal)
            ).readText(recovered.environment_id!, 'greeting.py'),
          ).toContain('saved by a short-lived application');
        }
      } finally {
        release();
        await maintaining;
        archive.mockRestore();
      }
    },
  );

  it.each(['size', 'count', 'compile'] as const)(
    'bounds idle collection after a permanent source %s limit and unlocks editing',
    async (limit) => {
      const selected = installedProject({ id: 'greeting-python-lab', version: '1.1.0' });
      const fresh = await freshStudy(selected);
      await fresh.send('checkpoint');
      const row = await store.get(fresh.id, principal.ownerId),
        commandId = randomUUID();
      row.state.position.stageIndex = limit === 'compile' ? 3 : 4;
      row.evaluation = {
        id: commandId,
        fingerprint: 'fixture',
        stageKey: stageKey(row),
        startedAt: new Date().toISOString(),
        ...(limit === 'compile' ? { purpose: 'compile' as const } : {}),
      };
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      await pool.query(
        `INSERT INTO sandbox_commands(environment_id,id,request_fingerprint,result_json,updated_at)
      VALUES($1,$2,'fixture',$3,now()-interval '20 minutes')`,
        [
          row.environment_id,
          commandId,
          JSON.stringify({
            id: commandId,
            state: 'exited',
            exitCode: 0,
            stdout: '',
            stderr: '',
            truncated: false,
          }),
        ],
      );
      if (limit !== 'count') {
        await writeFile(join(mocked.root, row.environment_id!, 'PLAN.md'), 'x'.repeat(600_000));
        await writeFile(
          join(mocked.root, row.environment_id!, 'src/greeting.py'),
          'x'.repeat(600_000),
        );
      } else {
        for (let n = 0; n < 257; n++)
          await writeFile(
            join(mocked.root, row.environment_id!, `src/generated${n}.py`),
            '# generated\n',
          );
      }
      await ageStudy(fresh.id);
      await maintainStudy(store, fresh.id, principal.ownerId);
      const failed = await store.get(fresh.id, principal.ownerId);
      expect(failed.evaluation).toBeNull();
      expect((await workbenchView(principal, fresh.id)).canEdit).toBe(true);
      expect(failed.checkpoint_failure).toMatchObject({ reason: 'source-limit', retryable: false });
      expect(failed.checkpoint_failure?.firstIdleFailureAt).toBeTruthy();
      await expireArchiveGrace(fresh.id);
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(
        await (await SandboxService.forOwner(principal)).get(row.environment_id!),
      ).toMatchObject({ state: 'destroyed' });
      expect(
        (await store.get(fresh.id, principal.ownerId)).archive_discard?.checkpointRevision,
      ).toBe(1);
    },
  );

  it('uses database time for inactivity even when the application clock is skewed', async () => {
    const fresh = await freshStudy();
    const row = await store.get(fresh.id, principal.ownerId);
    const realNow = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(realNow + 7 * 86400_000);
    try {
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(
        await (await SandboxService.forOwner(principal)).get(row.environment_id!),
      ).toMatchObject({ state: 'running' });
      await ageStudy(fresh.id);
      vi.setSystemTime(realNow - 7 * 86400_000);
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(
        await (await SandboxService.forOwner(principal)).get(row.environment_id!),
      ).toMatchObject({ state: 'destroyed' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('timestamps the first dirty generation with database time despite a skewed Date constructor', async () => {
    const fresh = await freshStudy();
    const row = await store.get(fresh.id, principal.ownerId);
    row.state.position.stageIndex = 3;
    await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    const before = await store.get(fresh.id, principal.ownerId);
    const text = await readFile(join(mocked.root, row.environment_id!, 'greeting.py'), 'utf8');
    const realNow = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(realNow + 7 * 86400_000);
    try {
      await commandStudy(principal, fresh.id, {
        id: randomUUID(),
        revision: before.revision,
        type: 'save',
        path: 'greeting.py',
        expectedHash: digest(text),
        text: text + '\n# skewed edit\n',
      });
      const dirty = await store.get(fresh.id, principal.ownerId);
      expect(
        Math.abs((await store.now()).getTime() - dirty.workspace_dirty_at!.getTime()),
      ).toBeLessThan(10_000);
      await pool.query(
        "UPDATE pbl_v3_studies SET workspace_dirty_at=now()-interval '2 minutes' WHERE id=$1",
        [fresh.id],
      );
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect((await store.get(fresh.id, principal.ownerId)).workspace_dirty_at).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not record loss from a stale dirty view after a successful checkpoint/release', async () => {
    const fresh = await freshStudy();
    await pool.query('UPDATE pbl_v3_studies SET workspace_dirty_at=now() WHERE id=$1', [fresh.id]);
    const stale = await store.get(fresh.id, principal.ownerId);
    await ageStudy(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    const { recordExpiredWorkspace } = await import('@/lib/server/pbl-v3/environment');
    await recordExpiredWorkspace(store, stale, await SandboxService.forOwner(principal));
    expect((await store.get(fresh.id, principal.ownerId)).archive_discard).toBeNull();
  });

  it('publishes periodic dirty work with a single study admission slot', async () => {
    const fresh = await freshStudy();
    await pool.query(
      "UPDATE pbl_v3_studies SET workspace_dirty_at=now()-interval '2 minutes' WHERE id=$1",
      [fresh.id],
    );
    const previousMax = pool.options.max;
    pool.options.max = 4;
    try {
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect((await store.get(fresh.id, principal.ownerId)).workspace_dirty_at).toBeNull();
    } finally {
      pool.options.max = previousMax;
    }
  });

  describe('periodic backup beside a running application', () => {
    /** A supervised application that keeps running until the provider confirms cancellation. */
    async function runApplication(environmentId: string) {
      const id = randomUUID(),
        file = join(mocked.root, environmentId, `.command-${id}`);
      const running = {
        id,
        state: 'running',
        stdout: '',
        stderr: '',
        exitCode: null,
        truncated: false,
      };
      await pool.query(
        "INSERT INTO sandbox_commands(environment_id,id,request_fingerprint,purpose,result_json) VALUES($1,$2,'fixture','application',$3)",
        [environmentId, id, JSON.stringify(running)],
      );
      await writeFile(file, JSON.stringify(running));
      const cancel = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'cancelCommand')
        .mockImplementation(async () => {
          await writeFile(file, JSON.stringify({ ...running, state: 'cancelled', exitCode: -15 }));
        });
      onTestFinished(() => cancel.mockRestore());
      const state = async () => JSON.parse(await readFile(file, 'utf8')).state as string;
      return { id, cancel, state };
    }
    async function backupDue(id: string) {
      await pool.query(
        "UPDATE pbl_v3_studies SET workspace_dirty_at=now()-interval '2 minutes' WHERE id=$1",
        [id],
      );
    }
    const headRevision = async (environmentId: string) =>
      (await (await SandboxService.forOwner(principal)).checkpoint(environmentId))?.revision ?? 0;
    /** An edit saved through the learner path. Writes stop an application; callers launch afterwards. */
    async function savedEdit(id: string, marker: string) {
      const row = await store.get(id, principal.ownerId);
      row.state.position.stageIndex = 3;
      await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      const current = await store.get(id, principal.ownerId);
      const text = await readFile(join(mocked.root, row.environment_id!, 'greeting.py'), 'utf8');
      await commandStudy(principal, id, {
        id: randomUUID(),
        revision: current.revision,
        type: 'save',
        path: 'greeting.py',
        expectedHash: digest(text),
        text: `${text}\n# ${marker}\n`,
      });
    }

    it('saves dirty edits without stopping the application, then restores them after an abrupt loss', async () => {
      const fresh = await freshStudy();
      await fresh.send('checkpoint');
      const environmentId = (await store.get(fresh.id, principal.ownerId)).environment_id!;
      await savedEdit(fresh.id, 'edit before the outage');
      const app = await runApplication(environmentId);
      const archive = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace');
      onTestFinished(() => archive.mockRestore());
      archive.mockClear();
      const before = await headRevision(environmentId);
      await backupDue(fresh.id);
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(await headRevision(environmentId)).toBe(before + 1);
      expect(app.cancel).not.toHaveBeenCalled();
      expect(await app.state()).toBe('running');
      const saved = await store.get(fresh.id, principal.ownerId);
      expect(saved.workspace_dirty_at).toBeNull();
      expect(saved.checkpoint_failure).toBeNull();
      // Clean now: later passes must not archive again while the application keeps running.
      expect(archive).toHaveBeenCalledTimes(1);
      await maintainStudy(store, fresh.id, principal.ownerId);
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(archive).toHaveBeenCalledTimes(1);
      expect(await headRevision(environmentId)).toBe(before + 1);
      // Abrupt loss: the provider resource disappears with no release.
      mocked.missing.add(environmentId);
      await learningView(principal, fresh.id);
      await fresh.send('prepare');
      const recovered = await store.get(fresh.id, principal.ownerId);
      expect(recovered.environment_id).not.toBe(environmentId);
      expect(recovered.archive_discard).toBeNull();
      expect(
        await (
          await SandboxService.forOwner(principal)
        ).readText(recovered.environment_id!, 'greeting.py'),
      ).toContain('edit before the outage');
    });

    it.each(['unchanged', 'changed'] as const)(
      'recovers honestly when sources are %s between the snapshot and the export',
      async (variant) => {
        const fresh = await freshStudy();
        const row = await store.get(fresh.id, principal.ownerId);
        const environmentId = row.environment_id!;
        const sandbox = await SandboxService.forOwner(principal);
        const files = await readFiles(sandbox, row, project);
        const fingerprint = filesFingerprint(files);
        const milestoneId = row.state.position.milestoneId!;
        const collected = row.state.collected[milestoneId]!;
        collected.plan = {
          id: 'plan',
          kind: 'plan',
          milestoneId,
          revision: 1,
          contentHash: digest(files['PLAN.md']!),
          workspaceRevisionId: fingerprint,
        };
        collected.code = {
          id: 'code',
          kind: 'code',
          milestoneId,
          revision: 1,
          value: 'reviewed',
          workspaceRevisionId: fingerprint,
        };
        collected.tests = {
          id: 'test',
          status: 'passed',
          evaluator: 'sandbox-command',
          milestoneId,
          stageIndex: 4,
          revision: { id: fingerprint, provider: 'sandbox', createdAt: '' },
          decisionRecordIds: [],
          startedAt: '',
          completedAt: '',
        };
        collected.planReviewCompleted = collected.codeReviewCompleted = true;
        row.state.position.stageIndex = 5;
        await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
        await fresh.send('checkpoint');
        const good = await headRevision(environmentId);
        const current = await store.get(fresh.id, principal.ownerId);
        await runApplication(environmentId);
        // The launch alone dirties the workspace, as the application path does.
        await store.markWorkspaceWriter(current);
        await backupDue(fresh.id);
        const original = E2BCompatibleSandboxProvider.prototype.exportWorkspace;
        const archive = vi
          .spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace')
          .mockImplementation(async function* (this: E2BCompatibleSandboxProvider, ...args) {
            if (variant === 'changed')
              await writeFile(
                join(mocked.root, environmentId, 'greeting.py'),
                `${files['greeting.py']}\n# written by the application\n`,
              );
            yield* original.apply(this, args);
          });
        try {
          await maintainStudy(store, fresh.id, principal.ownerId);
        } finally {
          archive.mockRestore();
        }
        expect(await headRevision(environmentId)).toBe(good + 1);
        const saved = await store.get(fresh.id, principal.ownerId);
        // Publication alone changes no teaching evidence or progress.
        expect(saved.state).toEqual(current.state);
        expect(saved.environment_recovery?.savedPosition?.fingerprint).toBe(fingerprint);
        mocked.missing.add(environmentId);
        await learningView(principal, fresh.id);
        await fresh.send('prepare');
        const recovered = await store.get(fresh.id, principal.ownerId);
        const restored = await sandbox.readText(recovered.environment_id!, 'greeting.py');
        const evidence = recovered.state.collected[milestoneId]!;
        if (variant === 'unchanged') {
          expect(restored).toBe(files['greeting.py']);
          expect(recovered.environment_recovery?.progressReset).toBe(false);
          expect(evidence.tests?.status).toBe('passed');
          expect(recovered.state.position.stageIndex).toBe(5);
        } else {
          // Saved fingerprint and archive disagree: the archive wins and is judged afresh.
          expect(restored).toContain('written by the application');
          expect(recovered.environment_recovery?.progressReset).toBe(true);
          expect(evidence.tests).toBeNull();
          expect(evidence.code).toBeNull();
          expect(evidence.codeReviewCompleted).toBe(false);
          expect(evidence.planReviewCompleted).toBe(true);
          expect(recovered.state.position.stageIndex).toBeLessThan(5);
          expect(recovered.state.status).toBe('waiting_for_student');
        }
        expect(recovered.environment_recovery?.checkpointRevision).toBe(good + 1);
      },
    );

    it.each([
      ['an application changing files during export', 'changed'],
      ['environment contention', 'busy'],
    ] as const)(
      'skips quietly on %s, keeps the earlier checkpoint and retries',
      async (_, kind) => {
        const fresh = await freshStudy();
        await fresh.send('checkpoint');
        const row = await store.get(fresh.id, principal.ownerId);
        const environmentId = row.environment_id!;
        await savedEdit(fresh.id, 'retried edit');
        const app = await runApplication(environmentId);
        await backupDue(fresh.id);
        const dirty = (await store.get(fresh.id, principal.ownerId)).workspace_dirty_at;
        const before = await headRevision(environmentId);
        const spy =
          kind === 'changed'
            ? vi
                .spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace')
                .mockImplementationOnce(async function* () {
                  throw new SandboxError('CHECKPOINT_CHANGED', 409, 'Workspace export changed.');
                })
            : vi
                .spyOn(SandboxService.prototype, 'assertWorkspaceIdle')
                .mockRejectedValueOnce(
                  new SandboxError('SANDBOX_CONFLICT', 409, 'busy', 'ENVIRONMENT_BUSY'),
                );
        onTestFinished(() => spy.mockRestore());
        await maintainStudy(store, fresh.id, principal.ownerId);
        const skipped = await store.get(fresh.id, principal.ownerId);
        expect(await headRevision(environmentId)).toBe(before);
        expect(skipped.checkpoint_failure).toBeNull();
        expect(skipped.lifecycle_error).toBeNull();
        expect(skipped.workspace_dirty_at).toEqual(dirty);
        await maintainStudy(store, fresh.id, principal.ownerId);
        expect(await headRevision(environmentId)).toBe(before + 1);
        expect(app.cancel).not.toHaveBeenCalled();
      },
    );

    it('keeps an earlier checkpoint and retries after a transient failure', async () => {
      const fresh = await freshStudy();
      await fresh.send('checkpoint');
      const environmentId = (await store.get(fresh.id, principal.ownerId)).environment_id!;
      await savedEdit(fresh.id, 'edit after failure');
      const app = await runApplication(environmentId);
      await backupDue(fresh.id);
      const before = await headRevision(environmentId);
      mocked.failExport = true;
      onTestFinished(() => {
        mocked.failExport = false;
      });
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(await headRevision(environmentId)).toBe(before);
      expect((await store.get(fresh.id, principal.ownerId)).checkpoint_failure).toMatchObject({
        retryable: true,
        besideApplication: true,
        firstIdleFailureAt: null,
      });
      mocked.failExport = false;
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(await headRevision(environmentId)).toBe(before + 1);
      const saved = await store.get(fresh.id, principal.ownerId);
      expect(saved.checkpoint_failure).toBeNull();
      expect(saved.lifecycle_error).toBeNull();
      expect(app.cancel).not.toHaveBeenCalled();
    });

    it('lets idle release retry a deterministic failure that needed the application running', async () => {
      const fresh = await freshStudy();
      await fresh.send('checkpoint');
      const environmentId = (await store.get(fresh.id, principal.ownerId)).environment_id!;
      await savedEdit(fresh.id, 'saved at idle release');
      const app = await runApplication(environmentId);
      await backupDue(fresh.id);
      const before = await headRevision(environmentId);
      const archive = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace')
        .mockImplementationOnce(async function* () {
          throw new SandboxError('CHECKPOINT_UNSUPPORTED_FILES', 409, 'A socket is open.');
        });
      onTestFinished(() => archive.mockRestore());
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect((await store.get(fresh.id, principal.ownerId)).checkpoint_failure).toMatchObject({
        reason: 'unsupported-files',
        retryable: false,
        besideApplication: true,
      });
      // The same generation is not exported again while the application still runs.
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(archive).toHaveBeenCalledTimes(1);
      expect(app.cancel).not.toHaveBeenCalled();
      await ageStudy(fresh.id);
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(app.cancel).toHaveBeenCalled();
      expect(archive).toHaveBeenCalledTimes(2);
      expect(await headRevision(environmentId)).toBe(before + 1);
      const released = await store.get(fresh.id, principal.ownerId);
      expect(released.archive_discard).toBeNull();
      expect(await (await SandboxService.forOwner(principal)).get(environmentId)).toMatchObject({
        state: 'destroyed',
      });
    });

    it.each(['app-data', 'app-source', 'storage'] as const)(
      'falls back to a strict teaching archive only for a conflicting live capture (%s)',
      async (change) => {
        const fresh = await freshStudy();
        const row = await store.get(fresh.id, principal.ownerId);
        const environmentId = row.environment_id!;
        const sandbox = await SandboxService.forOwner(principal);
        const app = await runApplication(environmentId);
        const before = await headRevision(environmentId);
        const archive = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace');
        onTestFinished(() => archive.mockRestore());
        archive.mockImplementationOnce(async function* () {
          if (change === 'storage')
            throw new SandboxError('SANDBOX_STORAGE_LIMIT', 507, 'Unavailable capacity.');
          await writeFile(
            join(mocked.root, environmentId, change === 'app-source' ? 'greeting.py' : 'app-data'),
            'changed',
          );
          throw new SandboxError('CHECKPOINT_CHANGED', 409, 'Workspace export changed.');
        });
        const saving = store.exclusive(fresh.id, () =>
          withLearningWorkspaceAccess(
            {
              ownerId: principal.ownerId,
              workspaceId: learningWorkspaceId(row.id),
              environmentIds: () => [environmentId],
              operations: ['checkpoint'],
            },
            () => saveStudyCheckpoint(sandbox, row, undefined, true),
          ),
        );
        if (change === 'app-data') await saving;
        else await expect(saving).rejects.toThrow();
        expect(await headRevision(environmentId)).toBe(before + (change === 'app-data' ? 1 : 0));
        expect(archive).toHaveBeenCalledTimes(change === 'app-data' ? 2 : 1);
        expect(await app.state()).toBe(change === 'storage' ? 'running' : 'cancelled');
      },
    );

    it('keeps stage checkpoints, idle release and recorded idle checks strict', async () => {
      const fresh = await freshStudy();
      const environmentId = (await store.get(fresh.id, principal.ownerId)).environment_id!;
      const sandbox = await SandboxService.forOwner(principal);
      const stage = await runApplication(environmentId);
      await expect(sandbox.assertRecordedWorkspaceIdle(environmentId)).rejects.toMatchObject({
        reason: 'WORKSPACE_COMMAND_ACTIVE',
      });
      await expect(
        withLearningWorkspaceAccess(
          {
            ownerId: principal.ownerId,
            workspaceId: learningWorkspaceId(fresh.id),
            environmentIds: () => [environmentId],
            operations: ['checkpoint'],
          },
          () => sandbox.prepareWorkspaceCheckpoint(environmentId, 0, AbortSignal.timeout(5_000)),
        ),
      ).rejects.toMatchObject({ reason: 'WORKSPACE_COMMAND_ACTIVE' });
      await fresh.send('checkpoint');
      expect(stage.cancel).toHaveBeenCalled();
      expect(await stage.state()).toBe('cancelled');
      stage.cancel.mockRestore();
      const idle = await runApplication(environmentId);
      await ageStudy(fresh.id);
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(idle.cancel).toHaveBeenCalled();
      expect(await idle.state()).toBe('cancelled');
      expect(await sandbox.get(environmentId)).toMatchObject({ state: 'destroyed' });
    });

    it.each(['evaluate', 'checkpoint'] as const)(
      'publishes the stopped preview before slow source capture finishes for %s',
      async (operation) => {
        const { AGENT_EVENT_NOTIFY_CHANNEL } =
          await import('@/lib/server/agent-runtime/event-notify-bus');
        const study = await freshStudy();
        let row = await store.get(study.id, principal.ownerId);
        row.state.position.stageIndex = 4;
        row.state.milestones[0]!.stageIndex = 4;
        row = await store.transaction((db) =>
          store.commit(db, row, { state: row.state, events: [] }),
        );
        const app = await runApplication(row.environment_id!);
        if (operation === 'checkpoint') {
          // The process can also exit independently. Observing that terminal result
          // must wake the preview even when no cancellation was requested.
          const path = join(mocked.root, row.environment_id!, `.command-${app.id}`);
          const receipt = JSON.parse(await readFile(path, 'utf8'));
          await writeFile(path, JSON.stringify({ ...receipt, state: 'exited', exitCode: 0 }));
        }
        const listener = await pool.connect();
        const notifications: string[] = [];
        const onNotify = (n: { payload?: string }) => {
          if (n.payload) notifications.push(n.payload);
        };
        listener.on('notification', onNotify);
        await listener.query(`LISTEN ${AGENT_EVENT_NOTIFY_CHANNEL}`);
        const captured = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const readTexts = SandboxService.prototype.readTexts;
        const reading = vi
          .spyOn(SandboxService.prototype, 'readTexts')
          .mockImplementationOnce(async function (this: SandboxService, ...args) {
            captured.resolve();
            await release.promise;
            return readTexts.apply(this, args);
          });
        mocked.liveNotifications = true;
        const command = study.send(operation);
        try {
          await Promise.race([captured.promise, command]);
          expect(reading).toHaveBeenCalledOnce();
          await vi.waitFor(() =>
            expect(notifications).toContain(JSON.stringify({ kind: 'session', sessionId: row.id })),
          );
          expect(await workbenchView(principal, row.id, { passive: true })).toMatchObject({
            revision: row.revision,
            stoppedApplicationRunIds: [app.id],
          });
          expect((await store.get(row.id, principal.ownerId)).evaluation).toBeNull();
          expect(app.cancel).toHaveBeenCalledTimes(operation === 'evaluate' ? 1 : 0);
        } finally {
          release.resolve();
          reading.mockRestore();
          mocked.liveNotifications = false;
          listener.off('notification', onNotify);
          await listener.query(`UNLISTEN ${AGENT_EVENT_NOTIFY_CHANNEL}`);
          listener.release();
          try {
            await command;
          } finally {
            await releasePreparationFixtures([row.id]);
          }
        }
      },
    );

    it('does not let relaunches postpone a backup, and a clean launch waits its turn', async () => {
      const fresh = await freshStudy();
      await fresh.send('checkpoint');
      const environmentId = (await store.get(fresh.id, principal.ownerId)).environment_id!;
      await runApplication(environmentId);
      const before = await headRevision(environmentId);
      // A clean workspace gets a fresh age from its first launch.
      const clean = await store.get(fresh.id, principal.ownerId);
      expect(clean.workspace_dirty_at).toBeNull();
      await store.markWorkspaceWriter(clean);
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(await headRevision(environmentId)).toBe(before);
      // Every save relaunches: the generation advances while the age is retained.
      await backupDue(fresh.id);
      const current = await store.get(fresh.id, principal.ownerId);
      const aged = current.workspace_dirty_at!.getTime();
      for (let n = 0; n < 5; n++) await store.markWorkspaceWriter(current);
      const relaunched = await store.get(fresh.id, principal.ownerId);
      expect(relaunched.workspace_dirty_at!.getTime()).toBeGreaterThan(aged);
      expect(relaunched.workspace_dirty_at!.getTime()).toBeLessThan(aged + 1_000);
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(await headRevision(environmentId)).toBe(before + 1);
    });
  });

  it.each(['poll', 'maintenance'] as const)(
    'retains a loss notice on confirmed dirty expiry observed by %s',
    async (mode) => {
      const fresh = await freshStudy();
      await fresh.send('checkpoint');
      const row = await store.get(fresh.id, principal.ownerId);
      await pool.query(
        'UPDATE pbl_v3_studies SET workspace_dirty_at=now(),environment_checked_at=NULL WHERE id=$1',
        [fresh.id],
      );
      mocked.missing.add(row.environment_id!);
      if (mode === 'poll') await learningView(principal, fresh.id);
      else await maintainStudy(store, fresh.id, principal.ownerId);
      expect((await store.get(fresh.id, principal.ownerId)).archive_discard).toMatchObject({
        checkpointRevision: 1,
        reason: 'unavailable',
      });
    },
  );

  async function maintenanceEnvironments(count: number) {
    const environments: string[] = [];
    onTestFinished(async () => {
      await pool.query(
        "UPDATE sandbox_environments SET state='destroyed' WHERE id=ANY($1::text[])",
        [environments],
      );
    });
    await pool.query(
      "UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp() WHERE state<>'destroyed'",
    );
    for (let n = 0; n < count; n++) {
      const study = await unpreparedStudy();
      const env = randomUUID();
      environments.push(env);
      await pool.query(
        `INSERT INTO sandbox_environments(id,owner_id,workspace_id,connection_fingerprint,resource_id,state,workspace_ready)
        VALUES($1,$2,$3,'test',$1,'running',true)`,
        [env, principal.ownerId, `pbl-${study.id}`],
      );
      await pool.query('UPDATE pbl_v3_studies SET environment_id=$2 WHERE id=$1', [study.id, env]);
    }
    return environments;
  }

  it('rotates maintenance beyond the first hundred environments durably', async () => {
    const environments = await maintenanceEnvironments(105);
    const visited: string[] = [];
    const scan = () =>
      maintainLearningEnvironments(async (_store, _id, _owner, environment) => {
        visited.push(environment!);
      });
    await scan();
    expect(visited).toHaveLength(100);
    await scan();
    expect(visited.toSorted()).toEqual(environments.toSorted());
    await scan();
    expect(visited).toHaveLength(105);
  });

  it('collects a pending execution on an already scheduled wake without polling unrelated work', async () => {
    const [pending, unrelated] = await maintenanceEnvironments(2);
    await pool.query(
      "UPDATE pbl_v3_studies SET evaluation=jsonb_build_object('id', id) WHERE environment_id=ANY($1::text[])",
      [[pending, unrelated]],
    );
    await pool.query(
      'UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp() WHERE id=$1',
      [unrelated],
    );
    const seen: string[] = [];
    const wake = vi.fn();
    const scan = createLearningLifecyclePass(
      async (_store, _id, _owner, environment) => {
        seen.push(environment!);
        if (seen.length === 1) return 'execution-pending';
      },
      undefined,
      wake,
    );
    await scan(true);
    expect(wake).toHaveBeenCalledOnce();
    // Another dispatch may already have scheduled the next pass. It can
    // arrive immediately after this worker observed a running command.
    await scan(true);
    await scan(true);
    expect(seen).toEqual([pending, pending]);
  });

  it('claims only live environments bound to the same study workspace and owner', async () => {
    const [bound, pending, detached, foreignOwner, wrongWorkspace, destroyed] =
      await maintenanceEnvironments(6);
    await pool.query(
      `UPDATE pbl_v3_studies SET environment_id=NULL,
       environment_recovery=jsonb_build_object('requestId', $1::text) WHERE environment_id=$1`,
      [pending],
    );
    await pool.query('UPDATE pbl_v3_studies SET environment_id=NULL WHERE environment_id=$1', [
      detached,
    ]);
    await pool.query("UPDATE sandbox_environments SET owner_id='other-owner' WHERE id=$1", [
      foreignOwner,
    ]);
    await pool.query(
      "UPDATE sandbox_environments SET workspace_id='app-'||substr(workspace_id,5) WHERE id=$1",
      [wrongWorkspace],
    );
    await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [destroyed]);
    const visited: string[] = [];
    await maintainLearningEnvironments(async (_store, _id, _owner, environment) => {
      visited.push(environment!);
    });
    expect(visited.toSorted()).toEqual([bound, pending].toSorted());
  });

  it('claims only free maintenance slots and lets another replica take over expired work', async () => {
    const environments = await maintenanceEnvironments(5);
    const firstSlot = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    const started: string[] = [];
    const slowScan = maintainLearningEnvironments(async (_store, _id, _owner, environment) => {
      started.push(environment!);
      await (started.length === 1 ? firstSlot.promise : blocked.promise);
    });
    const ageClaim = (environment: string, seconds: number) =>
      pool.query(
        "UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp()-$2*interval '1 second' WHERE id=$1",
        [environment, seconds],
      );
    try {
      await vi.waitFor(() => expect(started).toHaveLength(2));
      const untouched = await pool.query(
        'SELECT id FROM sandbox_environments WHERE id=ANY($1) AND maintenance_checked_at IS NULL',
        [environments],
      );
      expect(untouched.rowCount).toBe(3);
      firstSlot.resolve();
      await vi.waitFor(() => expect(started).toHaveLength(3));
      const other: string[] = [];
      const scanReplica = () =>
        maintainLearningEnvironments(async (_store, _id, _owner, environment) => {
          other.push(environment!);
        });
      await scanReplica();
      expect([...started, ...other].toSorted()).toEqual(environments.toSorted());
      await ageClaim(started[1], 25);
      await scanReplica();
      expect(other).toHaveLength(2);

      // Age a claim with its worker still blocked: handoff needs neither completion nor unlock.
      await ageClaim(started[1], 31);
      await Promise.all([scanReplica(), scanReplica()]);
      expect(other.slice(2)).toEqual([started[1]]);
      // The original scan must not loop back on its own expired claim.
      await ageClaim(started[2], 31);
    } finally {
      firstSlot.resolve();
      blocked.resolve();
      await slowScan;
    }
    expect(started).toHaveLength(3);
  });

  it('fills a free slot on later ticks while one long checkpoint remains in progress', async () => {
    const [slow, regular, later] = await maintenanceEnvironments(3);
    await pool.query(
      'UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp() WHERE id=ANY($1::text[])',
      [[regular, later]],
    );
    const due = (...ids: string[]) =>
      pool.query(
        "UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp()-interval '31 seconds' WHERE id=ANY($1::text[])",
        [ids],
      );
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const attempts: string[] = [];
    const scan = createLearningLifecyclePass(async (_store, _id, _owner, environment) => {
      attempts.push(environment!);
      if (environment === slow) await first.promise;
      if (environment === regular) await second.promise;
    });
    const initial = scan();
    let refill: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(attempts).toEqual([slow]));
      await due(slow, regular);
      refill = scan();
      await vi.waitFor(() => expect(attempts).toEqual([slow, regular]));
      await due(later);
      // With both slots occupied, the third environment stays unclaimed.
      await scan();
      expect(attempts).toEqual([slow, regular]);
      second.resolve();
      await refill;
      expect(attempts).toEqual([slow, regular, later]);
      // A later tick can renew the regular environment again while the long
      // checkpoint remains active, even though its own claim has expired.
      await due(regular);
      await scan();
      expect(attempts).toEqual([slow, regular, later, regular]);
    } finally {
      first.resolve();
      second.resolve();
      await Promise.allSettled([initial, refill]);
    }
  });

  it.each(['success', 'failure', 'shutdown'] as const)(
    'queues a second local claim behind a delayed query (%s)',
    async (outcome) => {
      const [a, b, target] = await maintenanceEnvironments(3);
      await pool.query(
        'UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp() WHERE id=$1',
        [target],
      );
      const releaseA = Promise.withResolvers<void>(),
        releaseB = Promise.withResolvers<void>();
      const releaseClaim = Promise.withResolvers<void>();
      const shutdown = new AbortController();
      let refills = 0;
      const original = pool.query;
      const query = vi.spyOn(pool, 'query').mockImplementation((async (...args: unknown[]) => {
        const params = args[1];
        if (
          String(args[0]).includes('e.maintenance_checked_at::text AS claimed_at') &&
          Array.isArray(params) &&
          params[2] === 1 &&
          ++refills === 1
        ) {
          await releaseClaim.promise;
          if (outcome === 'failure') throw new Error('Claim unavailable.');
        }
        return Reflect.apply(original, pool, args);
      }) as typeof pool.query);
      const seen: string[] = [];
      const scan = createLearningLifecyclePass(async (_store, _id, _owner, env) => {
        seen.push(env!);
        if (env === a) await releaseA.promise;
        if (env === b) await releaseB.promise;
        if (env === target) return 'local-admission-deferred';
      }, shutdown.signal);
      const scanning = scan();
      try {
        await vi.waitFor(() => expect(seen.toSorted()).toEqual([a, b].toSorted()));
        await pool.query(
          'UPDATE sandbox_environments SET maintenance_checked_at=NULL WHERE id=$1',
          [target],
        );
        releaseA.resolve();
        await vi.waitFor(() => expect(refills).toBe(1));
        releaseB.resolve();
        // Both workers have finished maintenance; the next claim must see the first result.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(refills).toBe(1);
        if (outcome === 'shutdown') shutdown.abort();
        releaseClaim.resolve();
        if (outcome === 'failure') await expect(scanning).rejects.toThrow('Claim unavailable.');
        else await scanning;
        expect(seen.filter((id) => id === target)).toHaveLength(1);
        // The submitted claim finished and handed its row back. Its queued
        // sibling and any subsequent refill must not submit SQL after stop.
        if (outcome === 'shutdown') expect(refills).toBe(1);
        const healthy: string[] = [];
        await maintainLearningEnvironments(async (_store, _id, _owner, env) => {
          healthy.push(env!);
        });
        expect(healthy).toEqual([target]);
      } finally {
        releaseA.resolve();
        releaseB.resolve();
        releaseClaim.resolve();
        await Promise.allSettled([scanning]);
        query.mockRestore();
      }
    },
  );

  it('hands locally refused maintenance to a healthy replica while keeping other claims cooled', async () => {
    const environments = await maintenanceEnvironments(8);
    const [deferred, sandboxBusy, studyBusy, locked, limited, failed, , older] = environments;
    await pool.query(
      'UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp() WHERE id=$1',
      [older],
    );
    const attempted: string[] = [];
    await maintainLearningEnvironments(async (_store, _id, _owner, environment) => {
      attempted.push(environment!);
      if (environment === deferred) return 'local-admission-deferred';
      if (environment === sandboxBusy) throw new SandboxError('SANDBOX_BUSY', 429, 'Busy.');
      if (environment === studyBusy) throw new SandboxError('PBL_BUSY', 429, 'Busy.', 'STUDY_BUSY');
      if (environment === locked)
        throw new SandboxError('SANDBOX_CONFLICT', 409, 'Busy.', 'STUDY_BUSY');
      if (environment === limited) throw new SandboxError('SANDBOX_LIMIT', 429, 'Limit reached.');
      if (environment === failed) throw new Error('Reconciliation failed.');
    });
    expect(attempted.toSorted()).toEqual(environments.filter((id) => id !== older).toSorted());

    // An older due environment still has priority over the recently returned claims.
    await pool.query(
      "UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp()-interval '1 hour' WHERE id=$1",
      [older],
    );
    const handled: string[] = [];
    const healthy = () =>
      maintainLearningEnvironments(async (_store, _id, _owner, environment) => {
        handled.push(environment!);
      });
    await healthy();
    expect(handled.slice(0, 2)).toContain(older);
    expect(handled.toSorted()).toEqual([older, deferred, sandboxBusy, studyBusy].toSorted());
    await healthy();
    expect(handled).toHaveLength(4);
  });

  it('preserves a newer maintenance claim when the old worker reports a late local refusal', async () => {
    const [environment] = await maintenanceEnvironments(1);
    const finish = Promise.withResolvers<void>();
    let started = false;
    const old = maintainLearningEnvironments(async () => {
      started = true;
      await finish.promise;
      return 'local-admission-deferred';
    });
    const handled: string[] = [];
    const healthy = () =>
      maintainLearningEnvironments(async (_store, _id, _owner, env) => {
        handled.push(env!);
      });
    try {
      await vi.waitFor(() => expect(started).toBe(true));
      await pool.query(
        "UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp()-interval '31 seconds' WHERE id=$1",
        [environment],
      );
      await healthy();
      expect(handled).toEqual([environment]);
    } finally {
      finish.resolve();
      await old;
    }
    await healthy();
    expect(handled).toEqual([environment]);
  });

  it('yields its returned environment when the same replica starts first on every tick', async () => {
    const [target, other] = await maintenanceEnvironments(2);
    await pool.query(
      'UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp() WHERE id=$1',
      [other],
    );
    const firstAttempts: string[] = [],
      healthyAttempts: string[] = [];
    let gate: Promise<void>;
    const first = createLearningLifecyclePass(async (_store, _id, _owner, env) => {
      firstAttempts.push(env!);
      await gate;
      if (env === target) return 'local-admission-deferred';
    });
    const healthy = createLearningLifecyclePass(async (_store, _id, _owner, env) => {
      healthyAttempts.push(env!);
    });
    const tick = async () => {
      const previousCount = firstAttempts.length;
      const finish = Promise.withResolvers<void>();
      gate = finish.promise;
      const scanning = first();
      try {
        await vi.waitFor(() => expect(firstAttempts.length).toBeGreaterThan(previousCount));
        // The healthy replica always polls before the first replica finishes its work.
        await healthy();
      } finally {
        finish.resolve();
        await scanning;
      }
    };
    await tick();
    expect(healthyAttempts).toEqual([]);
    await pool.query(
      "UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp()-interval '31 seconds' WHERE id=$1",
      [other],
    );
    await tick();
    expect(firstAttempts).toEqual([target, other]);
    expect(healthyAttempts).toEqual([target]);
  });

  it.each([
    { elapsed: 30, attemptsAfterNextPass: 1 },
    { elapsed: 75, attemptsAfterNextPass: 2 },
  ])(
    'retries a handoff on a single recovered replica after a $elapsed-second pause',
    async ({ elapsed, attemptsAfterNextPass }) => {
      const [target] = await maintenanceEnvironments(1);
      let attempts = 0;
      const scan = createLearningLifecyclePass(async () => {
        if (++attempts === 1) return 'local-admission-deferred';
      });
      await scan();
      await pool.query(
        "UPDATE sandbox_environments SET maintenance_checked_at=maintenance_checked_at-$2*interval '1 second' WHERE id=$1",
        [target, elapsed],
      );
      await scan();
      expect(attempts).toBe(attemptsAfterNextPass);
      await scan();
      expect(attempts).toBe(2);
      await scan();
      expect(attempts).toBe(2);
    },
  );

  it.each(['command', 'maintenance'] as const)(
    'protects a slow %s checkpoint when the configured lease is only sixty seconds',
    async (mode) => {
      mocked.lifetimeMs = 60_000;
      let reading: ReturnType<typeof vi.spyOn> | undefined;
      let renewing: ReturnType<typeof vi.spyOn> | undefined;
      try {
        const fresh = await freshStudy();
        const row = await store.get(fresh.id, principal.ownerId);
        const environmentId = row.environment_id!;
        await writeFile(join(mocked.root, environmentId, 'PLAN.md'), 'Protected short-lease plan');
        let elapsed = 0,
          expiresAt = 60_000;
        const originalRenew = E2BCompatibleSandboxProvider.prototype.renew;
        renewing = vi
          .spyOn(E2BCompatibleSandboxProvider.prototype, 'renew')
          .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
            await originalRenew.apply(this, args);
            if (args[0] === environmentId) expiresAt = Math.max(expiresAt, elapsed + args[2]);
          });
        const originalRead = E2BCompatibleSandboxProvider.prototype.readText;
        reading = vi
          .spyOn(E2BCompatibleSandboxProvider.prototype, 'readText')
          .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
            if (args[0] === environmentId) {
              elapsed = 75_000; // Model remote elapsed time without a wall-clock wait.
              if (elapsed >= expiresAt) throw new Error('Provider lease expired during snapshot');
            }
            return originalRead.apply(this, args);
          });
        if (mode === 'maintenance') {
          await ageStudy(fresh.id);
          await maintainStudy(store, fresh.id, principal.ownerId);
        } else await fresh.send('checkpoint');
        const service = await SandboxService.forOwner(principal);
        expect(await service.checkpoint(environmentId)).toMatchObject({ revision: 1 });
        if (mode === 'maintenance') {
          expect(await service.get(environmentId)).toMatchObject({ state: 'destroyed' });
          await fresh.send('prepare');
          const restored = await store.get(fresh.id, principal.ownerId);
          expect(await service.readText(restored.environment_id!, 'PLAN.md')).toBe(
            'Protected short-lease plan',
          );
        }
      } finally {
        reading?.mockRestore();
        renewing?.mockRestore();
        mocked.lifetimeMs = 300_000;
      }
    },
  );

  it.each(['file', 'listing'] as const)(
    'releases source snapshot %s admission at the shared deadline and fences late reads',
    async (kind) => {
      const fresh = await freshStudy();
      await fresh.send('checkpoint');
      const row = await store.get(fresh.id, principal.ownerId);
      const service = await SandboxService.forOwner(principal);
      let finish!: () => void;
      const reading = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'readText');
      const originalRead = reading.getMockImplementation()!;
      const listing = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'listWorkspace');
      const originalList = listing.getMockImplementation()!;
      const block = () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        });
      if (kind === 'file')
        reading.mockImplementationOnce(async function (
          this: E2BCompatibleSandboxProvider,
          ...args
        ) {
          await block();
          return originalRead.apply(this, args);
        });
      else {
        row.project = { ...project, sourceRoots: ['src'] };
        listing.mockImplementationOnce(async function (
          this: E2BCompatibleSandboxProvider,
          ...args
        ) {
          await block();
          return originalList.apply(this, args);
        });
      }
      const controller = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const deadline = vi
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((ms) => (ms === 120_000 ? controller.signal : timeout(ms)));
      const saving = store.exclusive(fresh.id, () => saveStudyCheckpoint(service, row));
      const outcome = saving.then(
        () => ({ saved: true }),
        (error: unknown) => ({ error }),
      );
      try {
        await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
        controller.abort(new DOMException('checkpoint deadline', 'TimeoutError'));
        const result = await Promise.race([
          outcome,
          new Promise((resolve) => setTimeout(() => resolve({ stillWaiting: true }), 1000)),
        ]);
        expect(result).toMatchObject({
          error: { stage: 'snapshot', failure: { reason: 'timeout' } },
        });
        expect(kind === 'file' ? reading.mock.calls[0]?.[3] : listing.mock.calls[0]?.[2]).toBe(
          controller.signal,
        );
        expect((await service.checkpoint(row.environment_id!))?.revision).toBe(1);
        await expect(store.exclusive(fresh.id, async () => 'available')).resolves.toBe('available');
        reading.mockRestore();
        listing.mockRestore();
        deadline.mockRestore();
        await fresh.send('checkpoint');
        finish();
        await new Promise((resolve) => setImmediate(resolve));
        expect((await service.checkpoint(row.environment_id!))?.revision).toBe(2);
        expect(row.environment_recovery?.savedPosition?.revision).toBe(1);
      } finally {
        finish?.();
        await outcome;
        reading.mockRestore();
        listing.mockRestore();
        deadline.mockRestore();
      }
    },
  );

  it('archives between-stage file edits before idle release and restores the same study', async () => {
    const fresh = await freshStudy();
    let row = await store.get(fresh.id, principal.ownerId);
    const source = Object.keys(project.files).find((name) => name !== 'PLAN.md')!;
    const code = 'def greet(name):\n    return f"Hello, {name}!"\n';
    await writeFile(join(mocked.root, row.environment_id!, source), code);
    row.workspace_dirty_at = new Date();
    await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    const before = await store.get(fresh.id, principal.ownerId);
    await ageStudy(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    await expect(
      (await SandboxService.forOwner(principal)).get(before.environment_id!),
    ).resolves.toMatchObject({ state: 'destroyed' });
    row = await store.get(fresh.id, principal.ownerId);
    expect(row.workspace_dirty_at).toBeNull();
    expect(row.revision).toBe(before.revision);
    expect(row.environment_recovery?.savedPosition?.revision).toBe(1);
    await fresh.send('prepare');
    row = await store.get(fresh.id, principal.ownerId);
    expect(row.id).toBe(fresh.id);
    expect(row.environment_id).not.toBe(before.environment_id);
    expect(
      await (await SandboxService.forOwner(principal)).readText(row.environment_id!, source),
    ).toBe(code);
    expect(row.state).toEqual(before.state);
  });

  it('bounds the dirty-work loss window without changing teaching revisions or releasing active use', async () => {
    const fresh = await freshStudy();
    await pool.query(
      "UPDATE pbl_v3_studies SET workspace_dirty_at=now()-interval '2 minutes' WHERE id=$1",
      [fresh.id],
    );
    const before = await store.get(fresh.id, principal.ownerId);
    await maintainStudy(store, fresh.id, principal.ownerId);
    const after = await store.get(fresh.id, principal.ownerId);
    expect(after.revision).toBe(before.revision);
    expect(after.workspace_dirty_at).toBeNull();
    expect(after.environment_recovery?.savedPosition?.revision).toBe(1);
    expect(
      await (await SandboxService.forOwner(principal)).get(after.environment_id!),
    ).toMatchObject({ state: 'running' });
  });

  it('does not count visible-page polling as learner activity or keepalive', async () => {
    const fresh = await freshStudy();
    await ageStudy(fresh.id);
    const before = await store.get(fresh.id, principal.ownerId);
    const renewals = mocked.renewals.length;
    await learningView(principal, fresh.id);
    await workbenchView(principal, fresh.id);
    const after = await store.get(fresh.id, principal.ownerId);
    expect(after.last_used_at).toEqual(before.last_used_at);
    expect(mocked.renewals).toHaveLength(renewals);
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(
      await (await SandboxService.forOwner(principal)).get(after.environment_id!),
    ).toMatchObject({ state: 'destroyed' });
  });

  it('retains an active turn after departure and keeps the learner inactivity clock at completion', async () => {
    const fresh = await freshStudy();
    const queued = (await fresh.send('chat')) as { sessionId: string };
    await pool.query(
      "UPDATE pbl_v3_roles SET turn_started_at=now()-interval '20 minutes' WHERE session_id=$1",
      [queued.sessionId],
    );
    await pool.query(
      "UPDATE pbl_v3_studies SET last_used_at=clock_timestamp()-($2::double precision*interval '1 millisecond') WHERE id=$1",
      [fresh.id, pblIdleTimeoutMs() / 2],
    );
    const before = await store.get(fresh.id, principal.ownerId);
    const renewals = mocked.renewals.length;
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(mocked.renewals.slice(renewals)).toContain(before.environment_id);
    expect(
      await (await SandboxService.forOwner(principal)).get(before.environment_id!),
    ).toMatchObject({ state: 'running' });
    const turn = await agents.claimNextSession('lifecycle-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await agents.finishSession(queued.sessionId, 'lifecycle-worker', {
      status: 'succeeded',
      expectedAttempt: turn!.attempt,
    });
    await maintainStudy(store, fresh.id, principal.ownerId);
    const after = await store.get(fresh.id, principal.ownerId);
    expect(after.last_used_at).toEqual(before.last_used_at);
    expect(
      await (await SandboxService.forOwner(principal)).get(after.environment_id!),
    ).toMatchObject({ state: 'running' });
  });

  it.each(['renewForCheckpoint', 'closeTerminal'] as const)(
    'retries idle maintenance after local saturation at %s without starting an archive failure',
    async (operation) => {
      const fresh =
        operation === 'closeTerminal' ? (await studyWithTerminal()).fresh : await freshStudy();
      await ageStudy(fresh.id);
      const before = await store.get(fresh.id, principal.ownerId);
      const service = await SandboxService.forOwner(principal);
      const attempt = vi
        .spyOn(SandboxService.prototype, operation)
        .mockRejectedValueOnce(new SandboxError('SANDBOX_BUSY', 429, 'Busy.'));
      onTestFinished(() => attempt.mockRestore());
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(attempt).toHaveBeenCalled();
      const deferred = await store.get(fresh.id, principal.ownerId);
      expect(deferred).toMatchObject({
        environment_id: before.environment_id,
        last_used_at: before.last_used_at,
        lifecycle_error: null,
        checkpoint_failure: null,
        archive_discard: null,
      });
      expect(await service.get(before.environment_id!)).toMatchObject({ state: 'running' });
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(await service.get(before.environment_id!)).toMatchObject({ state: 'destroyed' });
      expect(
        (await store.get(fresh.id, principal.ownerId)).environment_recovery?.savedPosition,
      ).toBeTruthy();
    },
  );

  it('retires the unpublished archive if local admission refuses checkpoint publication', async () => {
    const fresh = await freshStudy();
    await ageStudy(fresh.id);
    const row = await store.get(fresh.id, principal.ownerId);
    const environmentId = row.environment_id!;
    const service = await SandboxService.forOwner(principal);
    const previous = await service.checkpoint(environmentId);
    const exclusive = vi.spyOn(SandboxStore.prototype, 'exclusive');
    const prepare = SandboxService.prototype.prepareWorkspaceCheckpoint;
    const prepared = vi
      .spyOn(SandboxService.prototype, 'prepareWorkspaceCheckpoint')
      .mockImplementationOnce(async function (this: SandboxService, ...args) {
        const handle = await prepare.apply(this, args);
        exclusive.mockRejectedValueOnce(new SandboxError('SANDBOX_BUSY', 429, 'Busy.'));
        return handle;
      });
    onTestFinished(() => {
      prepared.mockRestore();
      exclusive.mockRestore();
    });
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(prepared).toHaveBeenCalledTimes(1);
    expect(await service.checkpoint(environmentId)).toEqual(previous);
    expect(
      (
        await pool.query(
          'SELECT state FROM sandbox_checkpoint_objects WHERE source_environment_id=$1',
          [environmentId],
        )
      ).rows,
    ).toContainEqual({ state: 'retired' });
    expect(await store.get(fresh.id, principal.ownerId)).toMatchObject({
      lifecycle_error: null,
      checkpoint_failure: null,
      archive_discard: null,
    });
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(await service.get(environmentId)).toMatchObject({ state: 'destroyed' });
    expect(await service.checkpoint(environmentId)).toMatchObject({
      revision: (previous?.revision ?? 0) + 1,
    });
  });

  it('lets another scheduler renew an active turn after local admission refused its lease', async () => {
    const fresh = await freshStudy();
    const { sessionId } = (await fresh.send('chat')) as { sessionId: string };
    const turn = await agents.claimNextSession('handoff-test', process.pid, {
      sessionId,
      leaseTtlMs: 60_000,
      maxAttempts: 1,
    });
    onTestFinished(async () => {
      await agents.finishSession(sessionId, 'handoff-test', {
        status: 'succeeded',
        expectedAttempt: turn!.attempt,
      });
      await releasePreparationFixtures([fresh.id]);
    });
    const before = await store.get(fresh.id, principal.ownerId);
    const environmentId = before.environment_id!;
    await pool.query(
      "UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp() WHERE id<>$1 AND state<>'destroyed'",
      [environmentId],
    );
    const renew = vi
      .spyOn(SandboxService.prototype, 'renewForCheckpoint')
      .mockRejectedValueOnce(new SandboxError('SANDBOX_BUSY', 429, 'Busy.'));
    onTestFinished(() => renew.mockRestore());
    const renewalStart = mocked.renewals.length;
    await maintainLearningEnvironments();
    expect(renew).toHaveBeenCalledTimes(1);
    expect(mocked.renewals.slice(renewalStart)).toEqual([]);
    await maintainLearningEnvironments();
    await maintainLearningEnvironments();
    expect(mocked.renewals.slice(renewalStart)).toEqual([environmentId]);
    expect(await store.get(fresh.id, principal.ownerId)).toMatchObject({
      environment_id: environmentId,
      last_used_at: before.last_used_at,
      lifecycle_error: null,
    });
  });

  it('keeps a provider renewal failure visible through later local contention', async () => {
    const fresh = await freshStudy();
    onTestFinished(() => releasePreparationFixtures([fresh.id]));
    const before = await store.get(fresh.id, principal.ownerId);
    const renewal = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'renew').mockRejectedValueOnce(
      Object.assign(new Error('private provider detail'), {
        name: 'private provider class',
        code: 'private provider code',
        status: 429,
      }),
    );
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      renewal.mockRestore();
      warning.mockRestore();
    });
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(warning.mock.calls).toContainEqual([
      '[pbl-lifecycle] Workspace maintenance deferred',
      {
        studyId: fresh.id,
        environmentId: before.environment_id,
        operation: 'renew',
        errorClass: 'Error',
        reason: 'unavailable',
        httpStatus: 429,
      },
    ]);
    expect((await store.get(fresh.id, principal.ownerId)).lifecycle_error).toBe(
      'checkpoint-unavailable',
    );
    const busy = vi
      .spyOn(SandboxService.prototype, 'renewForCheckpoint')
      .mockRejectedValueOnce(new SandboxError('SANDBOX_BUSY', 429, 'Busy.'));
    onTestFinished(() => busy.mockRestore());
    warning.mockClear();
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(busy).toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    expect((await store.get(fresh.id, principal.ownerId)).lifecycle_error).toBe(
      'checkpoint-unavailable',
    );
  });

  it('retains the current environment and exposes retryable failure when checkpoint export fails', async () => {
    const fresh = await freshStudy();
    await ageStudy(fresh.id);
    mocked.failExport = true;
    onTestFinished(() => {
      mocked.failExport = false;
    });
    await maintainStudy(store, fresh.id, principal.ownerId);
    const failed = await store.get(fresh.id, principal.ownerId);
    expect(failed.lifecycle_error).toBe('checkpoint-unavailable');
    expect(
      await (await SandboxService.forOwner(principal)).get(failed.environment_id!),
    ).toMatchObject({ state: 'running' });
    expect((await learningView(principal, fresh.id)).lifecycleError).toBe('checkpoint-unavailable');
    mocked.failExport = false;
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect((await store.get(fresh.id, principal.ownerId)).lifecycle_error).toBeNull();
    expect(
      await (await SandboxService.forOwner(principal)).get(failed.environment_id!),
    ).toMatchObject({ state: 'destroyed' });
  });

  it('shares activity across tabs and serializes competing reclaimers without duplicate checkpoints', async () => {
    const fresh = await freshStudy();
    await ageStudy(fresh.id);
    await store.exclusive(fresh.id, () => store.recordActivity(fresh.id, principal.ownerId));
    await maintainStudy(store, fresh.id, principal.ownerId);
    const row = await store.get(fresh.id, principal.ownerId);
    const service = await SandboxService.forOwner(principal);
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'running' });
    await ageStudy(fresh.id);
    await Promise.allSettled([
      maintainStudy(store, fresh.id, principal.ownerId),
      maintainStudy(new LearningStore(pool), fresh.id, principal.ownerId),
    ]);
    expect(await service.checkpoint(row.environment_id!)).toMatchObject({ revision: 1 });
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'destroyed' });
  });

  async function expireArchiveGrace(id: string) {
    await pool.query(
      `UPDATE pbl_v3_studies SET checkpoint_failure=checkpoint_failure ||
       jsonb_build_object('firstIdleFailureAt',
         to_char((now() - interval '10 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
       WHERE id=$1`,
      [id],
    );
  }

  async function studyWithTerminal() {
    const fresh = await freshStudy();
    await fresh.send('checkpoint');
    const row = await store.get(fresh.id, principal.ownerId);
    row.state.position.stageIndex = 3;
    row.state.milestones[0]!.stageIndex = 3;
    await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    const service = await SandboxService.forOwner(principal);
    const terminal = (await workbenchCommand(principal, fresh.id, {
      id: randomUUID(),
      revision: (await store.get(fresh.id, principal.ownerId)).revision,
      environmentId: row.environment_id!,
      epoch: await service.workspaceEpoch(row.environment_id!),
      action: 'terminal',
    })) as { id: string; state: string };
    expect(terminal.state).toBe('running');
    onTestFinished(() => {
      mocked.terminals.delete(terminal.id);
    });
    return { fresh, service, terminal, environmentId: row.environment_id! };
  }

  it.each(
    (
      [
        ['discard', 'input'],
        ['discard', 'resize'],
        ['release', 'input'],
        ['release', 'resize'],
      ] as const
    ).flatMap(([intent, action]) =>
      (['snapshot', 'discovery', 'permissions'] as const).map((timing) => ({
        intent,
        action,
        timing,
      })),
    ),
  )(
    'fences terminal $action after $intent intent committed during $timing',
    async ({ intent, action, timing }) => {
      const { fresh, service, terminal, environmentId } = await studyWithTerminal();
      const row = await store.get(fresh.id, principal.ownerId);
      const original = SandboxService.prototype.updateTerminal;
      const originalFind = E2BCompatibleSandboxProvider.prototype.findTerminal;
      const originalRoles = LearningStore.prototype.roles;
      const input = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'terminalInput');
      const resize = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'resizeTerminal');
      let committed = false;
      const commitIntent = async () => {
        if (committed) return;
        committed = true;
        if (intent === 'discard') {
          const saved = await service.checkpoint(environmentId);
          expect(
            await store.recordArchiveDiscard(row, {
              environmentId,
              at: (await store.now()).toISOString(),
              checkpointRevision: saved!.revision,
              checkpointAt: saved!.createdAt,
              reason: 'execution-unsettled',
            }),
          ).toBe(true);
        } else expect(await store.claimIdleRelease(row)).toBe(true);
      };
      const update = vi
        .spyOn(SandboxService.prototype, 'updateTerminal')
        .mockImplementation(async function (this: SandboxService, ...args) {
          if (timing === 'snapshot') await commitIntent();
          return original.apply(this, args);
        });
      const find = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'findTerminal')
        .mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
          const result = await originalFind.apply(this, args);
          if (timing === 'discovery') await commitIntent();
          return result;
        });
      const roles = vi.spyOn(LearningStore.prototype, 'roles').mockImplementation(async function (
        this: LearningStore,
        ...args
      ) {
        const result = await originalRoles.apply(this, args);
        if (timing === 'permissions') await commitIntent();
        return result;
      });
      try {
        await expect(
          workbenchCommand(principal, fresh.id, {
            id: randomUUID(),
            revision: row.revision,
            environmentId,
            action: 'input',
            terminalId: terminal.id,
            ...(action === 'input' ? { data: 'echo doomed\n' } : { cols: 90, rows: 24 }),
          }),
        ).rejects.toMatchObject({ reason: 'ENVIRONMENT_UNAVAILABLE' });
        expect(input).not.toHaveBeenCalled();
        expect(resize).not.toHaveBeenCalled();
        // Stop stays available after irreversible intent without Study admission.
        await store.exclusive(fresh.id, () =>
          workbenchCommand(principal, fresh.id, {
            id: randomUUID(),
            revision: row.revision,
            environmentId,
            action: 'stop',
          }),
        );
        expect(await service.terminal(environmentId, terminal.id)).toMatchObject({
          state: 'closed',
        });
      } finally {
        update.mockRestore();
        find.mockRestore();
        roles.mockRestore();
        input.mockRestore();
        resize.mockRestore();
        await withLearningWorkspaceAccess(
          {
            ownerId: principal.ownerId,
            workspaceId: learningWorkspaceId(fresh.id),
            environmentIds: () => [environmentId],
            operations: ['destroy'],
          },
          () => service.destroy(environmentId),
        );
      }
    },
  );

  it('closes an abandoned terminal before archiving its final writes and releasing the idle environment', async () => {
    const { fresh, service, terminal, environmentId } = await studyWithTerminal();
    const source = Object.keys(project.files).find((path) => path !== 'PLAN.md')!;
    const code =
      'def greet(name):\n    return f"Hello, {name}!"\n# terminal cleanup flushed this edit\n';
    const close = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'closeTerminal')
      .mockImplementation(async () => {
        await writeFile(join(mocked.root, environmentId, source), code);
        mocked.terminals.delete(terminal.id);
      });
    onTestFinished(() => close.mockRestore());
    await ageStudy(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(close).toHaveBeenCalledTimes(1);
    expect(await service.get(environmentId)).toMatchObject({ state: 'destroyed' });
    expect(await service.checkpoint(environmentId)).toMatchObject({ revision: 2 });
    const saved = await store.get(fresh.id, principal.ownerId);
    expect(saved.archive_discard).toBeNull();
    expect(saved.checkpoint_failure).toBeNull();
    await fresh.send('prepare');
    const restored = await store.get(fresh.id, principal.ownerId);
    expect(await service.readText(restored.environment_id!, source)).toBe(code);
  });

  it('keeps a terminal open for activity in another tab and for a running Agent turn', async () => {
    const { fresh, service, environmentId } = await studyWithTerminal();
    const close = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'closeTerminal');
    onTestFinished(() => close.mockRestore());
    await ageStudy(fresh.id);
    await store.recordActivity(fresh.id, principal.ownerId);
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(close).not.toHaveBeenCalled();
    const queued = (await fresh.send('chat')) as { sessionId: string };
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(close).not.toHaveBeenCalled();
    expect(await service.get(environmentId)).toMatchObject({ state: 'running' });
    const turn = await agents.claimNextSession('terminal-lifecycle-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await agents.finishSession(queued.sessionId, 'terminal-lifecycle-worker', {
      status: 'succeeded',
      expectedAttempt: turn!.attempt,
    });
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(close).not.toHaveBeenCalled();
    await ageStudy(fresh.id);
    // A stable task completion must also precede the simulated next inactivity window.
    await pool.query(
      "UPDATE agent_sessions SET updated_at=now()-interval '20 minutes' WHERE id=$1",
      [queued.sessionId],
    );
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(close).toHaveBeenCalledTimes(1);
    expect(await service.get(environmentId)).toMatchObject({ state: 'destroyed' });
  });

  it.each(['close', 'lookup'] as const)(
    'bounds abandoned terminal %s failures without archiving a possible writer',
    async (operation) => {
      const { fresh, service, environmentId } = await studyWithTerminal();
      const failure = vi
        .spyOn(
          E2BCompatibleSandboxProvider.prototype,
          operation === 'close' ? 'closeTerminal' : 'findTerminal',
        )
        .mockRejectedValue(new Error('Provider unavailable'));
      const archive = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace');
      onTestFinished(() => {
        failure.mockRestore();
        archive.mockRestore();
      });
      await ageStudy(fresh.id);
      await maintainStudy(store, fresh.id, principal.ownerId);
      const first = await store.get(fresh.id, principal.ownerId);
      expect(first.checkpoint_failure).toMatchObject({
        reason: 'execution-unsettled',
        stage: 'terminal',
      });
      expect(first.checkpoint_failure?.firstIdleFailureAt).toBeTruthy();
      expect(await service.get(environmentId)).toMatchObject({ state: 'running' });
      await maintainStudy(new LearningStore(pool), fresh.id, principal.ownerId);
      expect(
        (await store.get(fresh.id, principal.ownerId)).checkpoint_failure?.firstIdleFailureAt,
      ).toBe(first.checkpoint_failure?.firstIdleFailureAt);
      expect(archive).not.toHaveBeenCalled();
      await expireArchiveGrace(fresh.id);
      const renewals = mocked.renewals.length;
      const destroy = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'destroy')
        .mockRejectedValueOnce(new Error('Release unavailable.'));
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => {
        destroy.mockRestore();
        warning.mockRestore();
      });
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(warning).toHaveBeenCalledWith(
        '[pbl-lifecycle] Workspace maintenance deferred',
        expect.objectContaining({ environmentId, operation: 'release' }),
      );
      expect(await service.get(environmentId)).toMatchObject({ state: 'destroying' });
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(mocked.renewals).toHaveLength(renewals);
      expect(archive).not.toHaveBeenCalled();
      expect(await service.get(environmentId)).toMatchObject({ state: 'destroyed' });
      expect(await service.checkpoint(environmentId)).toMatchObject({ revision: 1 });
      expect((await learningView(principal, fresh.id)).archiveDiscard).toMatchObject({
        checkpointRevision: 1,
        reason: 'execution-unsettled',
      });
    },
  );

  it('retries a transient terminal cleanup failure and archives without extending idle time', async () => {
    const { fresh, service, environmentId } = await studyWithTerminal();
    const close = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'closeTerminal')
      .mockRejectedValueOnce(new Error('Close acknowledgement lost'));
    onTestFinished(() => close.mockRestore());
    await ageStudy(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    const failed = await store.get(fresh.id, principal.ownerId);
    expect(failed.checkpoint_failure?.stage).toBe('terminal');
    await maintainStudy(store, fresh.id, principal.ownerId);
    const saved = await store.get(fresh.id, principal.ownerId);
    expect(saved.last_used_at).toEqual(failed.last_used_at);
    expect(saved.checkpoint_failure).toBeNull();
    expect(saved.lifecycle_error).toBeNull();
    expect(saved.archive_discard).toBeNull();
    expect(await service.checkpoint(environmentId)).toMatchObject({ revision: 2 });
    expect(await service.get(environmentId)).toMatchObject({ state: 'destroyed' });
  });

  it('cancels pending terminal cleanup when the learner returns', async () => {
    const { fresh, service, environmentId } = await studyWithTerminal();
    const close = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'closeTerminal')
      .mockRejectedValue(new Error('Close unavailable'));
    onTestFinished(() => close.mockRestore());
    await ageStudy(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    await expireArchiveGrace(fresh.id);
    await store.recordActivity(fresh.id, principal.ownerId);
    const calls = close.mock.calls.length;
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(close).toHaveBeenCalledTimes(calls);
    expect((await store.get(fresh.id, principal.ownerId)).checkpoint_failure).toBeNull();
    expect(await service.get(environmentId)).toMatchObject({ state: 'running' });
  });

  it('bounds repeated idle archive failures and restores only the previous durable version with a loss notice', async () => {
    const fresh = await freshStudy();
    let row = await store.get(fresh.id, principal.ownerId);
    await writeFile(join(mocked.root, row.environment_id!, 'PLAN.md'), 'durable plan');
    await fresh.send('checkpoint');
    await writeFile(join(mocked.root, row.environment_id!, 'PLAN.md'), 'unarchived plan');
    await pool.query('UPDATE pbl_v3_studies SET workspace_dirty_at=now() WHERE id=$1', [fresh.id]);
    await ageStudy(fresh.id);
    mocked.failExport = true;
    onTestFinished(() => {
      mocked.failExport = false;
    });
    await maintainStudy(store, fresh.id, principal.ownerId);
    row = await store.get(fresh.id, principal.ownerId);
    const first = row.checkpoint_failure?.firstIdleFailureAt;
    expect(row.checkpoint_failure).toMatchObject({
      reason: 'unavailable',
      stage: 'archive',
      retryable: true,
    });
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(
      (await store.get(fresh.id, principal.ownerId)).checkpoint_failure?.firstIdleFailureAt,
    ).toBe(first);
    await expireArchiveGrace(fresh.id);
    const exportSpy = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace');
    onTestFinished(() => exportSpy.mockRestore());
    await maintainStudy(new LearningStore(pool), fresh.id, principal.ownerId);
    expect(exportSpy).not.toHaveBeenCalled();
    const service = await SandboxService.forOwner(principal);
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'destroyed' });
    expect(await service.checkpoint(row.environment_id!)).toMatchObject({ revision: 1 });
    expect((await learningView(principal, fresh.id)).archiveDiscard).toMatchObject({
      checkpointRevision: 1,
      reason: 'unavailable',
    });
    expect((await learningView(principal, fresh.id)).environment?.state).toBe('destroyed');
    mocked.failExport = false;
    await fresh.send('prepare');
    row = await store.get(fresh.id, principal.ownerId);
    expect(await service.readText(row.environment_id!, 'PLAN.md')).toBe('durable plan');
    expect(row.workspace_dirty_at).toBeNull();
    expect((await learningView(principal, fresh.id)).archiveDiscard?.checkpointAt).toBeTruthy();
  });

  it('does not retry deterministic failures until real activity, and never starts the release grace during active use', async () => {
    const fresh = await freshStudy();
    await pool.query(
      "UPDATE pbl_v3_studies SET workspace_dirty_at=now()-interval '2 minutes' WHERE id=$1",
      [fresh.id],
    );
    const exportSpy = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace')
      .mockImplementation(async function* () {
        yield* [];
        throw Object.assign(new Error('PRIVATE SIGNED URL'), { code: 'ASSET_STORAGE_PERMISSION' });
      });
    onTestFinished(() => exportSpy.mockRestore());
    await maintainStudy(store, fresh.id, principal.ownerId);
    const failed = await store.get(fresh.id, principal.ownerId);
    expect(failed.checkpoint_failure).toMatchObject({
      reason: 'storage-permission',
      retryable: false,
      firstIdleFailureAt: null,
    });
    expect(JSON.stringify(failed.checkpoint_failure)).not.toContain('PRIVATE');
    await ageStudy(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(exportSpy).toHaveBeenCalledTimes(1);
    expect(
      (await store.get(fresh.id, principal.ownerId)).checkpoint_failure?.firstIdleFailureAt,
    ).toBeTruthy();
    await store.recordActivity(fresh.id, principal.ownerId);
    expect((await store.get(fresh.id, principal.ownerId)).checkpoint_failure).toBeNull();
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(exportSpy).toHaveBeenCalledTimes(2);
    expect(
      (await store.get(fresh.id, principal.ownerId)).checkpoint_failure?.firstIdleFailureAt,
    ).toBeNull();
    expect(
      await (await SandboxService.forOwner(principal)).get(failed.environment_id!),
    ).toMatchObject({ state: 'running' });
  });

  it('persists discard intent before uncertain deletion, fences old writes and retries the same environment on return', async () => {
    const fresh = await freshStudy();
    const row = await store.get(fresh.id, principal.ownerId);
    await ageStudy(fresh.id);
    mocked.failExport = true;
    onTestFinished(() => {
      mocked.failExport = false;
    });
    await maintainStudy(store, fresh.id, principal.ownerId);
    await expireArchiveGrace(fresh.id);
    const destroy = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'destroy')
      .mockRejectedValueOnce(new Error('delete ack lost'));
    onTestFinished(() => destroy.mockRestore());
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect((await store.get(fresh.id, principal.ownerId)).archive_discard).toMatchObject({
      environmentId: row.environment_id,
      checkpointRevision: 0,
      checkpointAt: null,
    });
    await expect(fresh.send('chat')).rejects.toThrow('Prepare or recover');
    expect((await learningView(principal, fresh.id)).archiveDiscard?.checkpointRevision).toBe(0);
    mocked.failExport = false;
    await fresh.send('prepare');
    expect(destroy.mock.calls.map((call) => call[0])).toEqual([
      row.environment_id,
      row.environment_id,
    ]);
    const restored = await store.get(fresh.id, principal.ownerId);
    expect(restored.environment_id).not.toBe(row.environment_id);
    expect(restored.archive_discard?.checkpointRevision).toBe(0);
  });

  it('does not destroy a workspace if the durable discard record cannot be saved', async () => {
    const fresh = await freshStudy();
    await ageStudy(fresh.id);
    mocked.failExport = true;
    onTestFinished(() => {
      mocked.failExport = false;
    });
    await maintainStudy(store, fresh.id, principal.ownerId);
    await expireArchiveGrace(fresh.id);
    const save = vi
      .spyOn(store, 'recordArchiveDiscard')
      .mockRejectedValueOnce(new Error('DB unavailable'));
    onTestFinished(() => save.mockRestore());
    await maintainStudy(store, fresh.id, principal.ownerId);
    const row = await store.get(fresh.id, principal.ownerId);
    expect(row.archive_discard).toBeNull();
    expect(await (await SandboxService.forOwner(principal)).get(row.environment_id!)).toMatchObject(
      { state: 'running' },
    );
  });

  it.each(['unchanged', 'edited', 'early retry'])(
    'collects a dispatched formal test on restart (%s)',
    async (scenario) => {
      const study = await freshStudy();
      releaseStudyEnvironments(study.id);
      await advanceTo(study.id, 4);
      const before = await store.get(study.id, principal.ownerId);
      const request = { type: 'evaluate', id: randomUUID(), revision: before.revision };
      // The last maintenance pass ran just before the learner clicked Test.
      await pool.query(
        "UPDATE sandbox_environments SET maintenance_checked_at=clock_timestamp() WHERE state<>'destroyed'",
      );
      const provider = E2BCompatibleSandboxProvider.prototype;
      const dispatch = vi.spyOn(provider, 'startCommand');
      const interrupted = vi
        .spyOn(provider, 'readCommand')
        .mockRejectedValueOnce(new Error('Interrupted after dispatch'));
      onTestFinished(() => {
        interrupted.mockRestore();
        dispatch.mockRestore();
      });
      await expect(commandStudy(principal, study.id, request)).rejects.toThrow(
        'Interrupted after dispatch',
      );
      const retry = () => commandStudy(principal, study.id, request);
      if (scenario === 'early retry') {
        await expect(retry()).resolves.toEqual({ id: request.id, pending: true });
      }
      if (scenario === 'edited') {
        await writeFile(join(mocked.root, before.environment_id!, 'greeting.py'), '# changed\n');
      }

      // Fresh worker state, no client needed to collect the result.
      await Promise.all([maintainLearningEnvironments(), maintainLearningEnvironments()]);
      const after = await store.get(study.id, principal.ownerId);
      expect(after.evaluation).toBeNull();
      expect(after.state.position).toEqual(before.state.position);
      if (scenario === 'edited') {
        expect(after.state.collected.greeting?.tests).toBeNull();
        await expect(retry()).rejects.toMatchObject({ reason: 'PROGRESS_CHANGED' });
      } else {
        expect(after.state.collected.greeting?.tests).toMatchObject({
          id: request.id,
          status: 'passed',
        });
        await expect(retry()).resolves.toEqual({ id: request.id, collected: true });
      }
      await maintainStudy(store, study.id, principal.ownerId);
      const scores = await pool.query(
        `SELECT 1 FROM pbl_v3_events WHERE study_id=$1 AND event->>'type'='evaluation.recorded'
         AND event->'evaluation'->>'id'=$2`,
        [study.id, request.id],
      );
      expect(scores.rowCount).toBe(scenario === 'edited' ? 0 : 1);
      expect(dispatch).toHaveBeenCalledOnce();
      expect((await store.get(study.id, principal.ownerId)).state).toEqual(after.state);
    },
  );

  async function preparedBuild() {
    const lab = installedProject({ id: 'greeting-python-lab', version: '1.1.0' });
    const fresh = await freshStudy(lab);
    releaseStudyEnvironments(fresh.id);
    const row = await store.get(fresh.id, principal.ownerId);
    const stageIndex = lab.definition.milestones[0]!.stages.findIndex(
      (stage) => stage.kind === 'produce' && stage.writes === 'code',
    );
    row.state.position.stageIndex = stageIndex;
    row.state.milestones[0]!.stageIndex = stageIndex;
    await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    return fresh;
  }
  it('keeps an interrupted build receipt bound to the files that actually compiled', async () => {
    const { id } = await preparedBuild();
    const before = await store.get(id, principal.ownerId);
    const request = { type: 'compile', revision: before.revision, id: randomUUID() };
    const read = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'readCommand')
      .mockRejectedValueOnce(new Error('Interrupted after dispatch'));
    onTestFinished(() => read.mockRestore());
    const submit = () => commandStudy(principal, id, request);
    await expect(submit()).rejects.toThrow('Interrupted after dispatch');
    await maintainStudy(store, id, principal.ownerId);
    const evidence = async () =>
      (
        await pool.query('SELECT result FROM pbl_v3_commands WHERE study_id=$1 AND id=$2', [
          id,
          `build:${request.id}`,
        ])
      ).rows[0].result;
    const original = await evidence();
    expect(original.passed).toBe(true);
    // A legacy retry must not attach the old exit code to this new, invalid source.
    await writeFile(join(mocked.root, before.environment_id!, 'src/greeting.py'), 'def invalid(\n');
    const retry = await submit();
    await maintainStudy(store, id, principal.ownerId);
    expect(await evidence()).toEqual(original);
    expect(retry).toEqual({ id: request.id, collected: true });
  });
  it('collects a completed build without an open browser and makes collection idempotent', async () => {
    const fresh = await preparedBuild();
    await fresh.send('compile');
    const pending = await store.get(fresh.id, principal.ownerId);
    const executionId = pending.evaluation!.id;
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect((await store.get(fresh.id, principal.ownerId)).evaluation).toBeNull();
    expect(
      (
        await pool.query('SELECT result FROM pbl_v3_commands WHERE study_id=$1 AND id=$2', [
          fresh.id,
          `build:${executionId}`,
        ])
      ).rows[0].result.passed,
    ).toBe(true);
    await expect(
      commandStudy(principal, fresh.id, {
        id: randomUUID(),
        type: 'collect',
        revision: pending.revision,
        evaluationId: executionId,
      }),
    ).resolves.toEqual({ collected: true });
  });
  it('does not restart learner inactivity when a browser collects a finished build', async () => {
    const fresh = await preparedBuild();
    await fresh.send('compile');
    const pending = await store.get(fresh.id, principal.ownerId);
    await ageStudy(fresh.id);
    const idle = await store.get(fresh.id, principal.ownerId);
    // An open tab collects automatically; that is completion, not learner input.
    await commandStudy(principal, fresh.id, {
      id: randomUUID(),
      type: 'collect',
      revision: idle.revision,
      evaluationId: pending.evaluation!.id,
    });
    const collected = await store.get(fresh.id, principal.ownerId);
    expect(collected.evaluation).toBeNull();
    expect(collected.last_used_at).toEqual(idle.last_used_at);
  });
  it.each(['compile', 'evaluate'] as const)(
    'archives uncheckpointed edits after browser %s collection recovers',
    async (type) => {
      const lab = installedProject({ id: 'greeting-python-lab', version: '1.1.0' });
      const fresh = await freshStudy(lab);
      releaseStudyEnvironments(fresh.id);
      await fresh.send('checkpoint');
      let row = await store.get(fresh.id, principal.ownerId);
      const environmentId = row.environment_id!;
      const source = Object.keys(lab.files).find((path) => path.endsWith('.py'))!;
      const original = await readFile(join(mocked.root, environmentId, source), 'utf8');
      const edited = original + '\n# learner edit after the last checkpoint\n';
      const codeStage = lab.definition.milestones[0]!.stages.findIndex(
        (stage) => stage.kind === 'produce' && stage.writes === 'code',
      );
      row.state.position.stageIndex = codeStage;
      row.state.milestones[0]!.stageIndex = codeStage;
      row = await store.transaction((db) =>
        store.commit(db, row, { state: row.state, events: [] }),
      );
      await commandStudy(principal, fresh.id, {
        id: randomUUID(),
        type: 'save',
        revision: row.revision,
        path: source,
        text: edited,
        expectedHash: digest(original),
      });
      if (type === 'evaluate') {
        row = await store.get(fresh.id, principal.ownerId);
        const testStage = lab.definition.milestones[0]!.stages.findIndex(
          (stage) => stage.kind === 'check' && stage.checker === 'tests',
        );
        row.state.position.stageIndex = testStage;
        row.state.milestones[0]!.stageIndex = testStage;
        await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
      }
      await fresh.send(type);
      const pending = await store.get(fresh.id, principal.ownerId);
      await ageStudy(fresh.id);
      const lookup = vi
        .spyOn(SandboxService.prototype, 'command')
        .mockRejectedValueOnce(new Error('Temporary command lookup failure'));
      try {
        await maintainStudy(store, fresh.id, principal.ownerId);
      } finally {
        lookup.mockRestore();
      }
      const failed = await store.get(fresh.id, principal.ownerId);
      expect(failed.checkpoint_failure?.stage).toBe('collection');
      // Browser collection succeeds near the failure deadline, before the next maintenance pass.
      await expireArchiveGrace(fresh.id);
      await commandStudy(principal, fresh.id, {
        id: randomUUID(),
        type: 'collect',
        revision: failed.revision,
        evaluationId: pending.evaluation!.id,
      });
      const collected = await store.get(fresh.id, principal.ownerId);
      expect(collected.evaluation).toBeNull();
      expect(collected.last_used_at).toEqual(failed.last_used_at);
      await maintainStudy(store, fresh.id, principal.ownerId);
      const service = await SandboxService.forOwner(principal);
      expect((await service.get(environmentId)).state).toBe('destroyed');
      await fresh.send('prepare');
      const restored = await store.get(fresh.id, principal.ownerId);
      expect(await service.readText(restored.environment_id!, source)).toBe(edited);
      expect(collected.checkpoint_failure).toBeNull();
      expect(collected.lifecycle_error).toBeNull();
      expect((await store.get(fresh.id, principal.ownerId)).archive_discard).toBeNull();
      expect(await service.checkpoint(environmentId)).toMatchObject({ revision: 2 });
    },
  );
  it('clears a settled writer notice even when the learner returns during maintenance', async () => {
    const fresh = await freshStudy();
    const row = await store.get(fresh.id, principal.ownerId);
    await ageStudy(fresh.id);
    await store.recordCheckpointFailure(await store.get(fresh.id, principal.ownerId), {
      environmentId: row.environment_id!,
      reason: 'execution-unsettled',
      stage: 'execution',
      retryable: true,
      firstIdleFailureAt: new Date().toISOString(),
      dirtyAt: null,
    });
    const stale = await store.get(fresh.id, principal.ownerId);
    expect(stale.lifecycle_error).toBe('checkpoint-unavailable');
    // Activity clears the failure cycle but not its notice; maintenance holds the older snapshot.
    await store.recordActivity(fresh.id, principal.ownerId);
    await store.clearCheckpointFailure(stale, 'execution');
    const current = await store.get(fresh.id, principal.ownerId);
    expect(current.checkpoint_failure).toBeNull();
    expect(current.lifecycle_error).toBeNull();
    // A different stage's live failure is not cleared by a settled writer.
    await store.recordCheckpointFailure(current, {
      environmentId: row.environment_id!,
      reason: 'unavailable',
      stage: 'archive',
      retryable: true,
      firstIdleFailureAt: null,
      dirtyAt: null,
    });
    await store.clearCheckpointFailure(current, 'execution');
    expect((await store.get(fresh.id, principal.ownerId)).checkpoint_failure?.stage).toBe(
      'archive',
    );
  });
  it.each(['queued', 'reasoning', 'tool'] as const)(
    'preserves a healthy %s turn older than fifteen minutes',
    async (phase) => {
      const fresh = await freshStudy();
      const queued = (await fresh.send('chat')) as { sessionId: string };
      if (phase !== 'queued')
        await agents.claimNextSession('healthy-worker', process.pid, {
          sessionId: queued.sessionId,
          leaseTtlMs: 10000,
          maxAttempts: 5,
        });
      const before = await store.get(fresh.id, principal.ownerId);
      if (phase === 'tool')
        await pool.query(
          "INSERT INTO sandbox_commands(environment_id,id,request_fingerprint) VALUES($1,$2,'long-tool')",
          [before.environment_id, randomUUID()],
        );
      await pool.query(
        "UPDATE pbl_v3_roles SET turn_started_at=now()-interval '20 minutes' WHERE session_id=$1",
        [queued.sessionId],
      );
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(await agents.isCancelRequested(queued.sessionId)).toBe(false);
      expect((await agents.getSession(queued.sessionId))?.status).toBe(
        phase === 'queued' ? 'queued' : 'running',
      );
      expect((await store.get(fresh.id, principal.ownerId)).revision).toBe(before.revision);
      expect(
        await (await SandboxService.forOwner(principal)).get(before.environment_id!),
      ).toMatchObject({ state: 'running' });
    },
  );

  it.each(['queued', 'running'] as const)(
    'protects a departed learner’s healthy %s turn without interpreting inactivity as failure',
    async (status) => {
      const fresh = await freshStudy();
      onTestFinished(async () => {
        for (const binding of await store.roles(fresh.id))
          await agents.requestCancel(binding.session_id, { settle: true });
        const own = await store.get(fresh.id, principal.ownerId);
        await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
          own.environment_id,
        ]);
      });
      await fresh.send('checkpoint');
      const edited = await store.get(fresh.id, principal.ownerId);
      await writeFile(
        join(mocked.root, edited.environment_id!, 'greeting.py'),
        '# dirty edit after checkpoint\n',
      );
      await pool.query(
        'UPDATE pbl_v3_studies SET workspace_dirty_at=clock_timestamp() WHERE id=$1',
        [fresh.id],
      );
      const queued = (await fresh.send('chat')) as { sessionId: string };
      const claimed =
        status === 'running'
          ? await agents.claimNextSession('departed-worker', process.pid, {
              sessionId: queued.sessionId,
              leaseTtlMs: 10000,
              maxAttempts: 5,
            })
          : null;
      await ageStudy(fresh.id);
      const row = await store.get(fresh.id, principal.ownerId);
      const renewals = mocked.renewals.length;
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(mocked.renewals.length).toBeGreaterThan(renewals);
      expect((await agents.getSession(queued.sessionId))?.status).toBe(status);
      expect(await agents.isCancelRequested(queued.sessionId)).toBe(false);
      expect(
        await (await SandboxService.forOwner(principal)).get(row.environment_id!),
      ).toMatchObject({ state: 'running' });
      expect((await store.get(fresh.id, principal.ownerId)).idle_turn_cleanup).toBeNull();
      if (claimed)
        await agents.assertActiveLease(queued.sessionId, 'departed-worker', claimed.attempt, pool);
    },
  );

  it('does not turn explicit cancellation into new learner activity', async () => {
    const fresh = await freshStudy();
    const queued = (await fresh.send('chat')) as { sessionId: string };
    const claimed = await agents.claimNextSession('departure-ack-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await stageExplicitCleanup(fresh.id);
    const before = await store.get(fresh.id, principal.ownerId);
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(await agents.isCancelRequested(queued.sessionId)).toBe(true);
    await agents.finishSession(queued.sessionId, 'departure-ack-worker', {
      status: 'cancelled',
      expectedAttempt: claimed!.attempt,
    });
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect((await store.get(fresh.id, principal.ownerId)).last_used_at).toEqual(
      before.last_used_at,
    );
    expect(
      await (await SandboxService.forOwner(principal)).get(before.environment_id!),
    ).toMatchObject({ state: 'destroyed' });
  });

  it('archives safe edits after acknowledged cancellation even if the next pass is past the deadline', async () => {
    const fresh = await freshStudy();
    await fresh.send('checkpoint');
    const row = await store.get(fresh.id, principal.ownerId);
    await writeFile(
      join(mocked.root, row.environment_id!, 'greeting.py'),
      '# safe acknowledged edit\n',
    );
    await pool.query('UPDATE pbl_v3_studies SET workspace_dirty_at=clock_timestamp() WHERE id=$1', [
      fresh.id,
    ]);
    const queued = (await fresh.send('chat')) as { sessionId: string };
    const claim = await agents.claimNextSession('acknowledged-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await stageExplicitCleanup(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    await agents.finishSession(queued.sessionId, 'acknowledged-worker', {
      status: 'cancelled',
      expectedAttempt: claim!.attempt,
    });
    await pool.query(
      "UPDATE pbl_v3_studies SET idle_turn_cleanup=jsonb_set(idle_turn_cleanup,'{releaseAt}',to_jsonb((clock_timestamp()-interval '1 minute')::text)) WHERE id=$1",
      [fresh.id],
    );
    const renewals = mocked.renewals.length;
    await maintainStudy(new LearningStore(pool), fresh.id, principal.ownerId);
    expect(mocked.renewals).toHaveLength(renewals);
    const service = await SandboxService.forOwner(principal);
    expect(await service.get(row.environment_id!)).toMatchObject({ state: 'destroyed' });
    expect(await service.checkpoint(row.environment_id!)).toMatchObject({ revision: 2 });
    expect((await store.get(fresh.id, principal.ownerId)).archive_discard).toBeNull();
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect((await store.get(fresh.id, principal.ownerId)).archive_discard).toBeNull();
  });

  it('fences stale commands and fresh readiness checks after concurrent discard without changing revision', async () => {
    const fresh = await freshStudy();
    const queued = (await fresh.send('chat')) as { sessionId: string };
    await agents.claimNextSession('discard-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const stale = await store.get(fresh.id, principal.ownerId);
    const service = await SandboxService.forOwner(principal);
    const destroy = vi
      .spyOn(SandboxService.prototype, 'destroy')
      .mockImplementation(async (id) => service.get(id));
    try {
      await stageExplicitCleanup(fresh.id, true);
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect((await store.get(fresh.id, principal.ownerId)).revision).toBe(stale.revision);
      expect(await touchEnvironment(store, stale, service)).toMatchObject({
        workspaceReady: false,
      });
      await expect(
        store.transaction((db) => store.commit(db, stale, { state: stale.state, events: [] })),
      ).rejects.toThrow();
      const returned = await store.recordActivity(fresh.id, principal.ownerId);
      expect(returned.archive_discard).toBeTruthy();
    } finally {
      destroy.mockRestore();
      await maintainStudy(store, fresh.id, principal.ownerId);
    }
  });

  it('cannot publish an in-flight teaching checkpoint after forced release intent', async () => {
    const fresh = await freshStudy();
    await fresh.send('checkpoint');
    const queued = (await fresh.send('chat')) as { sessionId: string };
    await agents.claimNextSession('checkpoint-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    const row = await store.get(fresh.id, principal.ownerId);
    const service = await SandboxService.forOwner(principal);
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = E2BCompatibleSandboxProvider.prototype.exportWorkspace;
    const exporting = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace')
      .mockImplementation(async function* (this: E2BCompatibleSandboxProvider, ...args) {
        entered();
        await gate;
        yield* original.apply(this, args);
      });
    const destroy = vi
      .spyOn(SandboxService.prototype, 'destroy')
      .mockRejectedValue(new SandboxError('SANDBOX_CONFLICT', 409, 'busy', 'ENVIRONMENT_BUSY'));
    const saving = store.exclusive(fresh.id, () =>
      withLearningWorkspaceAccess(
        {
          ownerId: principal.ownerId,
          workspaceId: learningWorkspaceId(fresh.id),
          environmentIds: () => [row.environment_id],
          operations: ['checkpoint'],
        },
        () => saveStudyCheckpoint(service, row),
      ),
    );
    const outcome = saving.then(
      () => null,
      (error: unknown) => error,
    );
    try {
      await Promise.race([
        ready,
        outcome.then(() => {
          throw new Error('Checkpoint did not enter archive.');
        }),
      ]);
      await stageExplicitCleanup(fresh.id, true);
      await expect(maintainStudy(store, fresh.id, principal.ownerId)).rejects.toMatchObject({
        reason: 'ENVIRONMENT_BUSY',
      });
      release();
      expect(await outcome).toMatchObject({ code: 'CHECKPOINT_CHANGED' });
      expect(await service.checkpoint(row.environment_id!)).toMatchObject({ revision: 1 });
      await expect(store.saveEnvironmentRecovery(row)).rejects.toMatchObject({
        code: 'CHECKPOINT_CHANGED',
      });
    } finally {
      release();
      await outcome;
      exporting.mockRestore();
      destroy.mockRestore();
      await maintainStudy(store, fresh.id, principal.ownerId);
    }
  });

  it('keeps an explicit release deadline across maintenance instances and late heartbeats', async () => {
    const fresh = await freshStudy();
    const queued = (await fresh.send('chat')) as { sessionId: string };
    await agents.claimNextSession('silent-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await stageExplicitCleanup(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    const first = (await store.get(fresh.id, principal.ownerId)).idle_turn_cleanup;
    expect(first).toBeTruthy();
    await agents.heartbeat(queued.sessionId, 'silent-worker');
    await maintainStudy(new LearningStore(pool), fresh.id, principal.ownerId);
    expect((await store.get(fresh.id, principal.ownerId)).idle_turn_cleanup).toEqual(first);
    await pool.query(
      "UPDATE pbl_v3_studies SET idle_turn_cleanup=jsonb_set(idle_turn_cleanup,'{releaseAt}',to_jsonb((clock_timestamp()-interval '1 minute')::text)) WHERE id=$1",
      [fresh.id],
    );
    const renewals = mocked.renewals.length;
    await maintainStudy(new LearningStore(pool), fresh.id, principal.ownerId);
    expect(mocked.renewals).toHaveLength(renewals);
    expect((await agents.getSession(queued.sessionId))?.status).toBe('cancelled');
  });

  it('allows a returning learner to stop cleanup and explicitly retry a cancelled turn', async () => {
    const fresh = await freshStudy();
    const queued = (await fresh.send('chat')) as { sessionId: string };
    const claim = await agents.claimNextSession('return-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await stageExplicitCleanup(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    await store.recordActivity(fresh.id, principal.ownerId);
    const returned = await store.get(fresh.id, principal.ownerId);
    expect(returned.idle_turn_cleanup).toBeNull();
    await maintainStudy(new LearningStore(pool), fresh.id, principal.ownerId);
    expect((await agents.getSession(queued.sessionId))?.status).toBe('running');
    await agents.finishSession(queued.sessionId, 'return-worker', {
      status: 'cancelled',
      expectedAttempt: claim!.attempt,
    });
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect((await store.get(fresh.id, principal.ownerId)).last_used_at).toEqual(
      returned.last_used_at,
    );
    await fresh.send('retry');
    expect((await agents.getSession(queued.sessionId))?.status).toBe('queued');
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect((await store.get(fresh.id, principal.ownerId)).archive_discard).toBeNull();
  });

  it('fences explicit release while the cancelled turn teaching mutex is held', async () => {
    const fresh = await freshStudy();
    const queued = (await fresh.send('chat')) as { sessionId: string };
    await agents.claimNextSession('locked-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await stageExplicitCleanup(fresh.id, true);
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = store.exclusive(fresh.id, async () => {
      entered();
      await gate;
    });
    try {
      await ready;
      const renewals = mocked.renewals.length;
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(mocked.renewals).toHaveLength(renewals);
      expect((await agents.getSession(queued.sessionId))?.lease).toBeUndefined();
      const row = await store.get(fresh.id, principal.ownerId);
      expect(
        await (await SandboxService.forOwner(principal)).get(row.environment_id!),
      ).toMatchObject({ state: 'destroyed' });
    } finally {
      release();
      await held;
    }
  });

  it.each([false, true])(
    'a learner return during acknowledged cleanup archive cancels release, with archive failure: %s',
    async (fails) => {
      const fresh = await freshStudy();
      const queued = (await fresh.send('chat')) as { sessionId: string };
      const claim = await agents.claimNextSession('return-archive', process.pid, {
        sessionId: queued.sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      await stageExplicitCleanup(fresh.id);
      await maintainStudy(store, fresh.id, principal.ownerId);
      await agents.finishSession(queued.sessionId, 'return-archive', {
        status: 'cancelled',
        expectedAttempt: claim!.attempt,
      });
      const row = await store.get(fresh.id, principal.ownerId);
      let entered!: () => void, release!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const original = E2BCompatibleSandboxProvider.prototype.exportWorkspace;
      const archive = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace')
        .mockImplementation(async function* (this: E2BCompatibleSandboxProvider, ...args) {
          entered();
          await gate;
          if (fails) throw new Error('Archive failed');
          yield* original.apply(this, args);
        });
      const maintaining = maintainStudy(store, fresh.id, principal.ownerId);
      try {
        await Promise.race([
          ready,
          maintaining.then(() => {
            throw new Error('Archive did not start.');
          }),
        ]);
        const returned = await store.recordActivity(fresh.id, principal.ownerId);
        release();
        await maintaining;
        const after = await store.get(fresh.id, principal.ownerId);
        expect(after.last_used_at).toEqual(returned.last_used_at);
        expect(after.idle_turn_cleanup).toBeNull();
        expect(after.archive_discard).toBeNull();
        expect(after.checkpoint_failure).toBeNull();
        expect(
          await (await SandboxService.forOwner(principal)).get(row.environment_id!),
        ).toMatchObject({ state: 'running' });
      } finally {
        release();
        await Promise.allSettled([maintaining]);
        archive.mockRestore();
      }
    },
  );

  it('keeps committed safe-release intent through deletion contention and learner return', async () => {
    const fresh = await freshStudy();
    const queued = (await fresh.send('chat')) as { sessionId: string };
    const claim = await agents.claimNextSession('busy-delete', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await stageExplicitCleanup(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    await agents.finishSession(queued.sessionId, 'busy-delete', {
      status: 'cancelled',
      expectedAttempt: claim!.attempt,
    });
    await pool.query(
      "UPDATE pbl_v3_studies SET idle_turn_cleanup=jsonb_set(idle_turn_cleanup,'{releaseAt}',to_jsonb((clock_timestamp()-interval '1 minute')::text)) WHERE id=$1",
      [fresh.id],
    );
    const destroy = vi
      .spyOn(SandboxService.prototype, 'destroy')
      .mockRejectedValueOnce(new SandboxError('SANDBOX_CONFLICT', 409, 'busy', 'ENVIRONMENT_BUSY'));
    try {
      await maintainStudy(store, fresh.id, principal.ownerId);
      const saved = await store.get(fresh.id, principal.ownerId);
      expect(saved.idle_turn_cleanup?.releasing).toBe(true);
      expect(saved.archive_discard).toBeNull();
      await store.recordActivity(fresh.id, principal.ownerId);
      expect((await store.get(fresh.id, principal.ownerId)).idle_turn_cleanup).toEqual(
        saved.idle_turn_cleanup,
      );
      const renewals = mocked.renewals.length;
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(mocked.renewals).toHaveLength(renewals);
      expect(
        await (await SandboxService.forOwner(principal)).get(saved.environment_id!),
      ).toMatchObject({ state: 'destroyed' });
      await fresh.send('prepare');
      const restored = await store.get(fresh.id, principal.ownerId);
      expect(restored.environment_id).not.toBe(saved.environment_id);
      expect(restored.idle_turn_cleanup).toBeNull();
    } finally {
      destroy.mockRestore();
    }
  });

  it.each(['capacity', 'mutex'])(
    'protects a restored replacement during slow validation without deferred renewal under %s contention',
    async (contention) => {
      const previousMax = pool.options.max;
      pool.options.max = contention === 'capacity' ? 10 : 12;
      mocked.lifetimeMs = 60_000;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let preparing: Promise<unknown> | undefined;
      const originalRenew = E2BCompatibleSandboxProvider.prototype.renew;
      const originalRead = E2BCompatibleSandboxProvider.prototype.readText;
      const renew = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'renew');
      const read = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'readText');
      try {
        const fresh = await freshStudy();
        await ageStudy(fresh.id);
        await maintainStudy(store, fresh.id, principal.ownerId);
        const previous = await store.get(fresh.id, principal.ownerId);
        expect(previous.idle_turn_cleanup?.releasing).toBe(true);
        expect(Date.parse(previous.idle_turn_cleanup!.releaseAt)).toBeLessThan(
          (await store.now()).getTime(),
        );
        let elapsed = 20_000,
          expiresAt = 60_000,
          first = true;
        renew.mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
          await originalRenew.apply(this, args);
          if (args[0] !== previous.environment_id) expiresAt = elapsed + args[2];
        });
        read.mockImplementation(async function (this: E2BCompatibleSandboxProvider, ...args) {
          if (args[0] !== previous.environment_id) {
            if (first) {
              first = false;
              entered();
              await gate;
              elapsed = 75_000;
            }
            if (elapsed >= expiresAt)
              throw new Error('Replacement lease expired during validation');
          }
          return originalRead.apply(this, args);
        });
        preparing = fresh.send('prepare');
        const outcome = preparing.then(
          () => ({ prepared: true }),
          (error: unknown) => ({ error }),
        );
        await Promise.race([
          ready,
          outcome.then(() => {
            throw new Error('Restored source validation did not start.');
          }),
        ]);
        const pending = await store.get(fresh.id, principal.ownerId);
        const replacement = pending.environment_recovery!.requestId;
        expect(pending.environment_id).toBe(previous.environment_id);
        expect(replacement).not.toBe(previous.environment_id);
        expect(pending.idle_turn_cleanup).toEqual(previous.idle_turn_cleanup);
        const service = await SandboxService.forOwner(principal);
        expect(await service.get(replacement)).toMatchObject({ workspaceReady: true });
        const renewals = mocked.renewals.length;
        await expect(
          maintainStudy(store, fresh.id, principal.ownerId, replacement),
        ).rejects.toMatchObject({ reason: 'STUDY_BUSY' });
        expect(mocked.renewals.slice(renewals)).toEqual([]);
        // Foreground validation already owns enough lease for its bounded read.
        expect(expiresAt - elapsed).toBeGreaterThanOrEqual(180_000);
        release();
        expect(await outcome).toEqual({ prepared: true });
        const restored = await store.get(fresh.id, principal.ownerId);
        expect(restored.environment_id).toBe(replacement);
        expect(restored.idle_turn_cleanup).toBeNull();
      } finally {
        release();
        if (preparing) await Promise.allSettled([preparing]);
        read.mockRestore();
        renew.mockRestore();
        mocked.lifetimeMs = 300_000;
        pool.options.max = previousMax;
      }
    },
  );

  it('does not renew again when source snapshot crosses a departed cleanup deadline', async () => {
    const fresh = await freshStudy();
    const queued = (await fresh.send('chat')) as { sessionId: string };
    const claim = await agents.claimNextSession('crossing-deadline', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await stageExplicitCleanup(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    await agents.finishSession(queued.sessionId, 'crossing-deadline', {
      status: 'cancelled',
      expectedAttempt: claim!.attempt,
    });
    await pool.query(
      "UPDATE pbl_v3_studies SET idle_turn_cleanup=jsonb_set(idle_turn_cleanup,'{releaseAt}',to_jsonb((clock_timestamp()+interval '3 seconds')::text)) WHERE id=$1",
      [fresh.id],
    );
    const row = await store.get(fresh.id, principal.ownerId);
    let entered!: () => void,
      release!: () => void,
      first = true;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = SandboxService.prototype.readTexts;
    const read = vi.spyOn(SandboxService.prototype, 'readTexts').mockImplementation(async function (
      this: SandboxService,
      ...args
    ) {
      if (args[0] === row.environment_id && first) {
        first = false;
        entered();
        await gate;
      }
      return original.apply(this, args);
    });
    const maintaining = maintainStudy(store, fresh.id, principal.ownerId);
    try {
      await Promise.race([
        ready,
        maintaining.then(() => {
          throw new Error('Snapshot did not start.');
        }),
      ]);
      const remaining =
        Date.parse(row.idle_turn_cleanup!.releaseAt) - (await store.now()).getTime();
      expect(remaining).toBeGreaterThan(0);
      const renewals = mocked.renewals.length;
      await new Promise((resolve) => setTimeout(resolve, remaining + 50));
      release();
      await maintaining;
      expect(mocked.renewals).toHaveLength(renewals);
      expect(
        await (await SandboxService.forOwner(principal)).get(row.environment_id!),
      ).toMatchObject({ state: 'destroyed' });
      expect((await store.get(fresh.id, principal.ownerId)).archive_discard).toBeNull();
    } finally {
      release();
      await Promise.allSettled([maintaining]);
      read.mockRestore();
    }
  }, 15000);

  it('does not restore a stale idle-failure clock after a learner returns during terminal closure', async () => {
    const { fresh, service, environmentId } = await studyWithTerminal();
    let returned = false;
    const close = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'closeTerminal')
      .mockImplementation(async () => {
        if (!returned) {
          returned = true;
          await store.recordActivity(fresh.id, principal.ownerId);
        }
        throw new Error('Terminal close failed.');
      });
    try {
      await ageStudy(fresh.id);
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect((await store.get(fresh.id, principal.ownerId)).checkpoint_failure).toBeNull();
      await ageStudy(fresh.id);
      await maintainStudy(store, fresh.id, principal.ownerId);
      const row = await store.get(fresh.id, principal.ownerId);
      expect(row.checkpoint_failure?.stage).toBe('terminal');
      expect(
        Math.abs(
          Date.parse(row.checkpoint_failure!.firstIdleFailureAt!) - (await store.now()).getTime(),
        ),
      ).toBeLessThan(10_000);
      expect(row.archive_discard).toBeNull();
      expect(await service.get(environmentId)).toMatchObject({ state: 'running' });
    } finally {
      close.mockRestore();
    }
  });

  it('does not re-lease a forced-cancelled local run before its old setup settles', async () => {
    const fresh = await freshStudy();
    await fresh.send('checkpoint');
    const queued = (await fresh.send('chat')) as { sessionId: string };
    const realClaim = agents.claimNextSession.bind(agents);
    const claims = vi
      .spyOn(agents, 'claimNextSession')
      .mockImplementation((worker, pid, options) =>
        realClaim(worker, pid, { ...options, sessionId: queued.sessionId }),
      );
    const runnerTools = await import('@/lib/server/pbl-v3/runner-tools');
    const configure = runnerTools.teachingRunnerConfig;
    let entered = false,
      first = true,
      release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const setup = vi
      .spyOn(runnerTools, 'teachingRunnerConfig')
      .mockImplementation(async (input) => {
        if (input.sessionId === queued.sessionId && first) {
          first = false;
          entered = true;
          await gate;
        }
        return configure(input);
      });
    const runner = startAgentRunner();
    try {
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
      const old = await agents.getSession(queued.sessionId);
      expect(old?.lease).toBeTruthy();
      await agents.requestCancel(queued.sessionId, { settle: true });
      await fresh.send('retry');
      await vi.waitFor(
        () =>
          expect(
            claims.mock.calls.some((call) => call[2].excludeSessionIds?.includes(queued.sessionId)),
          ).toBe(true),
        { timeout: 5000 },
      );
      expect((await agents.getSession(queued.sessionId))?.status).toBe('queued');
      release();
      await vi.waitFor(
        async () => {
          const leased = (
            await Promise.all(claims.mock.results.map((result) => result.value))
          ).filter(Boolean);
          expect(leased.length).toBeGreaterThanOrEqual(2);
          expect(leased[1]?.lease?.workerId).not.toBe(old!.lease!.workerId);
        },
        { timeout: 5000 },
      );
      expect(await agents.heartbeat(queued.sessionId, old!.lease!.workerId)).toBe(false);
      expect(
        await agents.finishSession(queued.sessionId, old!.lease!.workerId, {
          status: 'succeeded',
          expectedAttempt: old!.attempt,
        }),
      ).toBe(false);
    } finally {
      release();
      await runner.stop();
      setup.mockRestore();
      claims.mockRestore();
      mocked.responses.length = 0;
    }
  });

  it('recovers an actual orphan through the runner lease and reclaims after completion', async () => {
    const fresh = await freshStudy();
    const queued = (await fresh.send('chat')) as { sessionId: string };
    const previous = await agents.claimNextSession('lost-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await pool.query('UPDATE agent_sessions SET lease_heartbeat_at=0 WHERE id=$1', [
      queued.sessionId,
    ]);
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(await agents.isCancelRequested(queued.sessionId)).toBe(false);
    const recovered = await agents.claimNextSession('replacement-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    expect(recovered).toMatchObject({
      claimReason: 'orphaned',
      attempt: previous!.attempt + 1,
    });
    expect(await agents.heartbeat(queued.sessionId, 'lost-worker')).toBe(false);
    expect(
      await agents.finishSession(queued.sessionId, 'lost-worker', {
        status: 'succeeded',
        expectedAttempt: previous!.attempt,
      }),
    ).toBe(false);
    await agents.finishSession(queued.sessionId, 'replacement-worker', {
      status: 'succeeded',
      expectedAttempt: recovered!.attempt,
    });
    const beforeFinish = await store.get(fresh.id, principal.ownerId);
    await maintainStudy(store, fresh.id, principal.ownerId);
    const finished = await store.get(fresh.id, principal.ownerId);
    expect(finished.last_used_at).toEqual(beforeFinish.last_used_at);
    await pool.query(
      "UPDATE agent_sessions SET updated_at=now()-interval '20 minutes' WHERE id=$1",
      [queued.sessionId],
    );
    await ageStudy(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(
      await (await SandboxService.forOwner(principal)).get(finished.environment_id!),
    ).toMatchObject({ state: 'destroyed' });
  });

  it.each([false, true])(
    'bounds a permanently unknown command even when cancellation fails: %s',
    async (cancelFails) => {
      const fresh = await freshStudy();
      const row = await store.get(fresh.id, principal.ownerId);
      const id = randomUUID();
      const unknown = {
        id,
        state: 'unknown',
        stdout: '',
        stderr: '',
        exitCode: null,
        truncated: false,
      };
      await pool.query(
        "INSERT INTO sandbox_commands(environment_id,id,request_fingerprint,result_json,created_at) VALUES($1,$2,'fixture',$3,now()-interval '20 minutes')",
        [row.environment_id, id, JSON.stringify(unknown)],
      );
      await writeFile(
        join(mocked.root, row.environment_id!, `.command-${id}`),
        JSON.stringify(unknown),
      );
      const cancel = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'cancelCommand');
      if (cancelFails) cancel.mockRejectedValue(new Error('Provider unavailable'));
      const exportSpy = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'exportWorkspace');
      onTestFinished(() => {
        cancel.mockRestore();
        exportSpy.mockRestore();
      });
      await ageStudy(fresh.id);
      await maintainStudy(store, fresh.id, principal.ownerId);
      const failure = (await store.get(fresh.id, principal.ownerId)).checkpoint_failure;
      expect(failure).toMatchObject({ reason: 'execution-unsettled', stage: 'execution' });
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(
        (await store.get(fresh.id, principal.ownerId)).checkpoint_failure?.firstIdleFailureAt,
      ).toBe(failure?.firstIdleFailureAt);
      await expireArchiveGrace(fresh.id);
      const renewals = mocked.renewals.length;
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(mocked.renewals).toHaveLength(renewals);
      expect(exportSpy).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalled();
      const view = await learningView(principal, fresh.id);
      expect(view.environment?.state).toBe('destroyed');
      expect(view.archiveDiscard?.reason).toBe('execution-unsettled');
      await fresh.send('prepare');
      expect((await store.get(fresh.id, principal.ownerId)).environment_id).not.toBe(
        row.environment_id,
      );
    },
  );

  it('reclaims an uncertain replacement even while the study still references its expired predecessor', async () => {
    const fresh = await freshStudy();
    const original = await store.get(fresh.id, principal.ownerId);
    mocked.missing.add(original.environment_id!);
    mocked.loseCreateAck = mocked.hideDiscovery = true;
    onTestFinished(() => {
      mocked.loseCreateAck = mocked.hideDiscovery = false;
    });
    await expect(fresh.send('prepare')).rejects.toThrow();
    mocked.loseCreateAck = mocked.hideDiscovery = false;
    const pending = await store.get(fresh.id, principal.ownerId);
    const replacement = pending.environment_recovery!.requestId;
    expect(replacement).not.toBe(original.environment_id);
    expect(pending.environment_id).toBe(original.environment_id);
    await ageStudy(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId, replacement);
    expect(await (await SandboxService.forOwner(principal)).get(replacement)).toMatchObject({
      state: 'destroyed',
    });
  });
  it('opens owned completed read-only studies with sandboxes disabled while keeping execution gated', async () => {
    const completed = await freshStudy();
    const row = await store.get(completed.id, principal.ownerId);
    await recordLearningEvidence(pool, row, 'coder', 'artifact', {
      artifactKind: 'final',
      files: { 'PLAN.md': 'Final plan.' },
    });
    const documents = new PgDocumentStore<
      import('@/lib/types/stage').Scene,
      import('@/lib/types/stage').Stage
    >(pool, { withTransaction: (fn) => store.transaction(fn) });
    await documents.saveDocument({
      stage: { id: row.stage_id, name: 'Completed review', createdAt: 1, updatedAt: 1 },
      scenes: [],
    });
    await claimStageMeta(pool, row.stage_id, principal.ownerId);
    await pool.query(
      "UPDATE pbl_v3_studies SET state=jsonb_set(state,'{status}','\"completed\"') WHERE id=$1",
      [completed.id],
    );
    const running = await unpreparedStudy();
    const active = await store.get(running.id, principal.ownerId);
    await documents.saveDocument({
      stage: { id: active.stage_id, name: 'Active execution', createdAt: 1, updatedAt: 1 },
      scenes: [],
    });
    await claimStageMeta(pool, active.stage_id, principal.ownerId);
    const service = vi
      .spyOn(SandboxService, 'forOwner')
      .mockRejectedValue(new SandboxError('SANDBOX_DISABLED', 503, 'Sandboxes disabled.'));
    onTestFinished(() => service.mockRestore());
    expect((await openStudy(principal, row.stage_id, row.scene_id)).id).toBe(completed.id);
    expect(service).not.toHaveBeenCalled();
    expect(await learningView(principal, completed.id)).toMatchObject({
      reportAvailable: true,
      completedFilesAvailable: true,
      files: ['PLAN.md'],
    });
    await expect(completed.send('prepare')).rejects.toMatchObject({ code: 'SANDBOX_DISABLED' });
    await expect(openStudy(principal, active.stage_id, active.scene_id)).rejects.toMatchObject({
      code: 'SANDBOX_DISABLED',
    });
    await expect(openStudy(principal, randomUUID(), 'scene')).rejects.toMatchObject({
      code: 'SANDBOX_DISABLED',
    });
    await expect(
      openStudy({ ...principal, ownerId: 'foreign-owner' }, row.stage_id, row.scene_id),
    ).rejects.toMatchObject({ code: 'SANDBOX_DISABLED' });
    service.mockRestore();
    await expect(
      openStudy({ ...principal, ownerId: 'foreign-owner' }, row.stage_id, row.scene_id),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('restores completed project files without reopening teaching or allocating for a report read', async () => {
    const fresh = await freshStudy();
    const row = await store.get(fresh.id, principal.ownerId);
    row.state.status = 'completed';
    await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    await ageStudy(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    const allocations = mocked.creates.length;
    expect((await learningView(principal, fresh.id)).reportAvailable).toBe(true);
    expect((await learningReport(principal, fresh.id)).studyId).toBe(fresh.id);
    expect(mocked.creates).toHaveLength(allocations);
    await fresh.send('prepare');
    const restored = await store.get(fresh.id, principal.ownerId);
    expect(restored.state.status).toBe('completed');
    expect(restored.environment_id).not.toBe(row.environment_id);
    await expect(fresh.send('chat')).rejects.toThrow('completed');
  });

  it('does not authorize maintenance against another owner or an unrelated environment', async () => {
    const fresh = await freshStudy();
    const row = await store.get(fresh.id, principal.ownerId);
    await expect(
      SandboxService.forLearningMaintenance(fresh.id, 'another-owner', row.environment_id!),
    ).rejects.toMatchObject({ code: 'SANDBOX_NOT_FOUND' });
    await expect(
      SandboxService.forLearningMaintenance(randomUUID(), principal.ownerId, row.environment_id!),
    ).rejects.toMatchObject({ code: 'SANDBOX_NOT_FOUND' });
  });

  it('aborts lock waiting promptly and never retains a PG connection between retries', async () => {
    const fresh = await freshStudy();
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = store.exclusive(fresh.id, async () => {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await ready;
    const controller = new AbortController();
    const waiting = store.waitForExclusive(
      fresh.id,
      async () => {
        throw new Error('must not enter');
      },
      controller.signal,
    );
    const outcome = expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await pool.query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
    controller.abort();
    await outcome;
    release();
    await held;
  });
  it('archives a terminal model request failure after inactivity and restores progress for retry', async () => {
    const fresh = await freshStudy();
    const queued = (await fresh.send('chat')) as { sessionId: string };
    const claim = await agents.claimNextSession('failed-request-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await agents.finishSession(queued.sessionId, 'failed-request-worker', {
      status: 'failed',
      error: '[MODEL_REQUEST_IDLE_TIMEOUT] no upstream feedback',
      expectedAttempt: claim!.attempt,
    });
    const before = await store.get(fresh.id, principal.ownerId);
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(
      await (await SandboxService.forOwner(principal)).get(before.environment_id!),
    ).toMatchObject({ state: 'running' });
    await pool.query(
      "UPDATE agent_sessions SET updated_at=now()-interval '20 minutes' WHERE id=$1",
      [queued.sessionId],
    );
    await ageStudy(fresh.id);
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(
      await (await SandboxService.forOwner(principal)).get(before.environment_id!),
    ).toMatchObject({ state: 'destroyed' });
    expect((await store.get(fresh.id, principal.ownerId)).state).toEqual(before.state);
    expect((await learningView(principal, fresh.id, { passive: true })).roleRun).toMatchObject({
      status: 'failed',
      canRetry: true,
      failureCode: 'MODEL_REQUEST_IDLE_TIMEOUT',
    });
    await fresh.send('prepare');
    await fresh.send('retry');
    expect((await agents.getSession(queued.sessionId))?.status).toBe('queued');
    const restored = await store.get(fresh.id, principal.ownerId);
    expect(restored.state).toEqual(before.state);
    expect(restored.environment_id).not.toBe(before.environment_id);
  });

  async function idleFor(id: string, ms: number) {
    await pool.query(
      "UPDATE pbl_v3_studies SET last_used_at=clock_timestamp()-($2::double precision*interval '1 millisecond') WHERE id=$1",
      [id, ms],
    );
  }
  async function environmentState(environmentId: string) {
    return (await (await SandboxService.forOwner(principal)).get(environmentId)).state;
  }
  // Stay within the suite's active sandbox budget, including replacements prepared mid-test.
  function releaseStudyEnvironments(id: string) {
    onTestFinished(async () => {
      await pool.query(
        `UPDATE sandbox_environments SET state='destroyed'
         WHERE owner_id=$1 AND workspace_id=$2 AND state<>'destroyed'`,
        [principal.ownerId, `pbl-${id}`],
      );
    });
  }

  it('defaults to thirty minutes of learner inactivity before releasing a settled study', async () => {
    const configured = process.env.OPENMAIC_PBL_IDLE_TIMEOUT_MS;
    delete process.env.OPENMAIC_PBL_IDLE_TIMEOUT_MS;
    onTestFinished(() => {
      if (configured !== undefined) process.env.OPENMAIC_PBL_IDLE_TIMEOUT_MS = configured;
    });
    expect(pblIdleTimeoutMs()).toBe(1_800_000);
    const fresh = await freshStudy();
    releaseStudyEnvironments(fresh.id);
    const environmentId = (await store.get(fresh.id, principal.ownerId)).environment_id!;
    await idleFor(fresh.id, pblIdleTimeoutMs() - 60_000);
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(await environmentState(environmentId)).toBe('running');
    await idleFor(fresh.id, pblIdleTimeoutMs() + 1_000);
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(await environmentState(environmentId)).toBe('destroyed');
  });

  it.each(['succeeded', 'failed', 'cancelled'] as const)(
    'releases at the first pass after a %s turn ends past the learner idle deadline',
    async (status) => {
      const fresh = await freshStudy();
      releaseStudyEnvironments(fresh.id);
      const queued = (await fresh.send('chat')) as { sessionId: string };
      const environmentId = (await store.get(fresh.id, principal.ownerId)).environment_id!;
      const claim = await agents.claimNextSession('departed-worker', process.pid, {
        sessionId: queued.sessionId,
        leaseTtlMs: 10000,
        maxAttempts: 5,
      });
      // Healthy work far beyond the learner's idle window stays protected.
      await idleFor(fresh.id, pblIdleTimeoutMs() + pblArchiveFailureGraceMs() + 60_000);
      const before = await store.get(fresh.id, principal.ownerId);
      const renewals = mocked.renewals.length;
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(mocked.renewals.slice(renewals)).toContain(environmentId);
      expect(await environmentState(environmentId)).toBe('running');
      expect(await agents.isCancelRequested(queued.sessionId)).toBe(false);
      await agents.finishSession(queued.sessionId, 'departed-worker', {
        status,
        ...(status === 'failed' ? { error: 'fixture' } : {}),
        expectedAttempt: claim!.attempt,
      });
      // Completion ends protection; it is not activity and grants no extra reading window.
      await maintainStudy(store, fresh.id, principal.ownerId);
      expect(await environmentState(environmentId)).toBe('destroyed');
      const released = await store.get(fresh.id, principal.ownerId);
      // A normal checkpointed release, never the failure path's release without archive.
      expect(released.archive_discard).toBeNull();
      expect(released.idle_turn_cleanup).toMatchObject({ environmentId, releasing: true });
      expect(released.environment_recovery?.savedPosition).toBeDefined();
      expect(
        await (await SandboxService.forOwner(principal)).checkpoint(environmentId),
      ).toBeTruthy();
      expect(released.last_used_at).toEqual(before.last_used_at);
      expect(released.state).toEqual(before.state);
      expect((await agents.getSession(queued.sessionId))?.status).toBe(status);
    },
  );

  it('fails a silent departed turn, releases, and restores it as retryable', async () => {
    const fresh = await freshStudy();
    releaseStudyEnvironments(fresh.id);
    const queued = (await fresh.send('chat')) as { sessionId: string };
    const before = await store.get(fresh.id, principal.ownerId);
    await agents.claimNextSession('silent-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await idleFor(fresh.id, pblIdleTimeoutMs() + 60_000);
    // Inactivity alone never cancels or fails a turn that is still reporting progress.
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect((await agents.getSession(queued.sessionId))?.status).toBe('running');
    expect(await environmentState(before.environment_id!)).toBe('running');
    const { expireStalledTeachingTurns } = await import('@/lib/server/pbl-v3/execution-watchdog');
    await pool.query(
      "UPDATE pbl_v3_roles SET execution_progress_at=clock_timestamp()-interval '16 minutes' WHERE session_id=$1",
      [queued.sessionId],
    );
    await expireStalledTeachingTurns();
    expect(await agents.getSession(queued.sessionId)).toMatchObject({ status: 'failed' });
    await maintainStudy(store, fresh.id, principal.ownerId);
    expect(await environmentState(before.environment_id!)).toBe('destroyed');
    const failed = (await learningView(principal, fresh.id, { passive: true })).roleRun;
    expect(failed).toMatchObject({
      status: 'failed',
      canRetry: true,
      failureCode: 'AGENT_EXECUTION_IDLE_TIMEOUT',
    });
    await fresh.send('prepare');
    const restored = await store.get(fresh.id, principal.ownerId);
    expect(restored.environment_id).not.toBe(before.environment_id);
    expect(restored.state).toEqual(before.state);
    expect((await learningView(principal, fresh.id)).roleRun).toEqual(failed);
    await fresh.send('retry');
    expect((await agents.getSession(queued.sessionId))?.status).toBe('queued');
  });

  it('reports a committed release as unavailable to passive views before deletion completes', async () => {
    const fresh = await freshStudy();
    releaseStudyEnvironments(fresh.id);
    const queued = (await fresh.send('chat')) as { sessionId: string };
    const claim = await agents.claimNextSession('release-view-worker', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await agents.finishSession(queued.sessionId, 'release-view-worker', {
      status: 'failed',
      error: 'fixture',
      expectedAttempt: claim!.attempt,
    });
    const observed = await learningView(principal, fresh.id, { passive: true });
    expect(observed.environment?.ready).toBe(true);
    await idleFor(fresh.id, pblIdleTimeoutMs() + 1_000);
    const idle = await store.get(fresh.id, principal.ownerId);
    expect(await store.claimIdleRelease(idle)).toBe(true);
    for (const options of [
      { passive: true },
      { passive: true, checkHealth: false },
      {
        passive: true,
        observation: {
          revision: observed.revision,
          environmentId: observed.environmentId,
          environment: observed.environment,
          files: observed.files,
          evaluation: observed.evaluation,
        },
      },
    ])
      expect((await learningView(principal, fresh.id, options)).environment?.ready).toBe(false);
    expect((await agents.getSession(queued.sessionId))?.status).toBe('failed');
  });

  it('keeps a finished turn verdict when a restored checkpoint resets progress', async () => {
    const study = await freshTeachingStudy();
    releaseStudyEnvironments(study.id);
    // The turn ends with the tutor's reply, as a departed learner leaves it.
    const answered = await chatTurn(study.id, 'Please continue teaching.', [
      textResponse('Explain this part in your own words.'),
    ]);
    expect(answered.session.status, answered.session.error).toBe('succeeded');
    const row = await store.get(study.id, principal.ownerId);
    const binding = (await store.roles(study.id)).find(
      (candidate) => candidate.stage_key === stageKey(row),
    )!;
    expect(binding.session_id).toBe(study.sessionId);
    const shown = (await learningView(principal, study.id)).roleRun;
    expect(shown).toMatchObject({ status: 'succeeded', canRetry: false });
    // The restored files invalidate later evidence.
    row.state.collected[row.state.position.milestoneId!]!.plan = {
      id: randomUUID(),
      kind: 'plan',
      milestoneId: row.state.position.milestoneId!,
      revision: 0,
      workspaceRevisionId: 'stale',
      contentHash: digest('stale plan'),
      contentLength: 10,
    } as never;
    await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
    await pool.query("UPDATE sandbox_environments SET state='destroyed' WHERE id=$1", [
      row.environment_id,
    ]);
    await study.send('prepare');
    const restored = await store.get(study.id, principal.ownerId);
    expect(restored.environment_recovery).toMatchObject({ progressReset: true });
    expect(restored.environment_recovery?.progressResetAt).toEqual(expect.any(String));
    const after = (await learningView(principal, study.id)).roleRun;
    expect(after).toMatchObject({ status: 'succeeded', canRetry: false, failure: null });
    expect((await agents.getSession(binding.session_id))?.status).toBe('succeeded');
  });

  it('records a retried turn start without inventing learner feedback', async () => {
    const fresh = await freshStudy();
    const queued = (await fresh.send('chat')) as { sessionId: string };
    const turn = await agents.claimNextSession('retry-deadline', process.pid, {
      sessionId: queued.sessionId,
      leaseTtlMs: 10000,
      maxAttempts: 5,
    });
    await agents.finishSession(queued.sessionId, 'retry-deadline', {
      status: 'failed',
      error: 'fixture',
      expectedAttempt: turn!.attempt,
    });
    const before = await store.binding(queued.sessionId);
    await pool.query(
      "UPDATE pbl_v3_roles SET turn_started_at=now()-interval '20 minutes' WHERE session_id=$1",
      [queued.sessionId],
    );
    await fresh.send('retry');
    await maintainStudy(store, fresh.id, principal.ownerId);
    const after = await store.binding(queued.sessionId);
    expect(after!.feedback_seq).toBe(before!.feedback_seq);
    expect(after!.turn_started_at.getTime()).toBeGreaterThan(Date.now() - 10000);
    expect((await agents.getSession(queued.sessionId))?.status).toBe('queued');
  });
  it.each([false, true])(
    'orders application launches independently of timestamps, including legacy receipts: %s',
    async (legacy) => {
      const originalApplication = project.application;
      const health = createServer((_req, res) => res.end('ready'));
      await new Promise<void>((resolve) => health.listen(0, '127.0.0.1', resolve));
      project.application = {
        title: 'Learner application',
        description: 'An optional interactive artifact.',
        argv: ['python3', 'greeting.py'],
        port: (health.address() as { port: number }).port,
        healthPath: '/',
      };
      const ids: string[] = [],
        launches: string[] = [];
      const originalStart = E2BCompatibleSandboxProvider.prototype.startCommand;
      const start = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'startCommand')
        .mockImplementation(async function (
          this: E2BCompatibleSandboxProvider,
          id,
          operation,
          input,
        ) {
          if (!input.command.startsWith('exec '))
            return originalStart.call(this, id, operation, input);
          expect(input.timeoutMs).toBe(3_585_000);
          launches.push(input.id);
          await writeFile(
            join(mocked.root, id, `.command-${input.id}`),
            JSON.stringify({
              id: input.id,
              state: 'running',
              stdout: '',
              stderr: '',
              exitCode: null,
              truncated: false,
            }),
          );
        });
      const cancel = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'cancelCommand')
        .mockImplementation(async (id, _operation, commandId) => {
          const path = join(mocked.root, id, `.command-${commandId}`);
          const result = JSON.parse(await readFile(path, 'utf8'));
          await writeFile(path, JSON.stringify({ ...result, state: 'cancelled', exitCode: -15 }));
        });
      vi.stubEnv('OPENMAIC_SECRET_KEY', 'local-secret-'.repeat(4));
      vi.stubEnv('OPENMAIC_PREVIEW_GATEWAY_KEY', 'local-gateway-'.repeat(4));
      vi.stubEnv('OPENMAIC_APP_ORIGIN', 'https://app.example.com');
      vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', 'https://{id}.preview-example.net');
      try {
        const fresh = await freshStudy();
        ids.push(fresh.id);
        const row = await store.get(fresh.id, principal.ownerId);
        const initial = {
          studyId: row.id,
          id: randomUUID(),
          environmentId: row.environment_id!,
          revision: row.revision,
          epoch: await (
            await SandboxService.forOwner(principal)
          ).workspaceEpoch(row.environment_id!),
          action: 'open',
        };
        expect(await applicationRequest(principal, initial)).toMatchObject({
          state: 'running',
          runId: initial.id,
          preview: expect.any(Object),
        });
        const sandbox = await SandboxService.forOwner(principal);
        cancel.mockClear();
        await readFiles(sandbox, row, project, undefined, { allowApplications: true });
        const plan = await sandbox.readText(row.environment_id!, 'PLAN.md');
        await withLearningWorkspaceAccess(
          {
            ownerId: principal.ownerId,
            workspaceId: learningWorkspaceId(row.id),
            environmentIds: () => [row.environment_id],
            operations: ['write'],
            preserveApplications: true,
          },
          () =>
            sandbox.compareAndWriteText(
              row.environment_id!,
              'PLAN.md',
              plan + '\n# revised plan',
              digest(plan),
            ),
        );
        expect(cancel).not.toHaveBeenCalled();
        const healthy = await workbenchView(principal, row.id, { passive: true });
        expect(healthy).not.toHaveProperty('stoppedApplicationRunIds');
        expect(healthy.applicationRuntime).toMatchObject({
          runId: initial.id,
          runState: 'running',
          launchPaused: false,
          sourceSequence: '0',
        });
        expect(await applicationRequest(principal, { ...initial, action: 'status' })).toMatchObject(
          { state: 'running', sourceChanged: false },
        );
        // An exclusive snapshot must pause input while the provider is still stopping
        // the application, before the command result or teaching revision changes.
        const cancelling = Promise.withResolvers<void>(),
          resumeCancel = Promise.withResolvers<void>();
        const finishCancel = cancel.getMockImplementation()!;
        cancel.mockImplementationOnce(async (...args) => {
          cancelling.resolve();
          await resumeCancel.promise;
          return finishCancel(...args);
        });
        const capture = readFiles(sandbox, row, project);
        try {
          await Promise.race([cancelling.promise, capture]);
          expect(await workbenchView(principal, row.id, { passive: true })).toMatchObject({
            revision: row.revision,
            applicationRuntime: { runId: initial.id, blockedBy: 'command', launchPaused: true },
          });
        } finally {
          resumeCancel.resolve();
          await capture.catch(() => {});
        }
        const captured = await capture;
        expect(captured['PLAN.md']).toContain('# revised plan');
        expect(cancel).toHaveBeenCalledOnce();
        expect(await workbenchView(principal, row.id, { passive: true })).toMatchObject({
          revision: row.revision,
          stoppedApplicationRunIds: [initial.id],
          applicationRuntime: { runId: initial.id, runState: 'cancelled', launchPaused: false },
        });
        // Reproduce a previous host being ahead of the next host by 60 seconds.
        // Legacy imports/upgrades have no sequence and must not outrank a new launch.
        await pool.query(
          `UPDATE pbl_v3_commands SET result=jsonb_set(
             CASE WHEN $3 THEN result-'launchSequence' ELSE result END,
             '{startedAt}',to_jsonb((clock_timestamp()+interval '60 seconds')::text))
           WHERE study_id=$1 AND id=$2`,
          [row.id, `application:${initial.id}`, legacy],
        );
        const restart = { ...initial, id: randomUUID(), action: 'restart' };
        expect(await applicationRequest(principal, restart)).toMatchObject({
          state: 'running',
          runId: restart.id,
          preview: expect.any(Object),
        });
        expect(await applicationRequest(principal, initial)).toMatchObject({ state: 'running' });
        expect(await applicationRequest(principal, { ...initial, id: randomUUID() })).toMatchObject(
          { state: 'running', preview: expect.any(Object) },
        );
        expect(await applicationRequest(principal, { ...initial, action: 'status' })).toMatchObject(
          { state: 'running' },
        );
        expect(launches).toEqual([initial.id, restart.id]);
        const receipt = (
          await pool.query('SELECT result FROM pbl_v3_commands WHERE study_id=$1 AND id=$2', [
            row.id,
            `application:${restart.id}`,
          ])
        ).rows[0].result;
        expect(receipt.launchSequence).toBe(legacy ? 1 : 2);
        expect((await store.get(row.id, principal.ownerId)).revision).toBe(row.revision);

        // A slow check of the process serving the preview may coincide with the next tutor's entry.
        const reading = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const readCommand = SandboxService.prototype.command;
        const slowRead = vi
          .spyOn(SandboxService.prototype, 'command')
          .mockImplementationOnce(async function (this: SandboxService, ...args) {
            reading.resolve();
            await release.promise;
            return readCommand.apply(this, args);
          });
        const checking = applicationRequest(principal, { ...initial, action: 'status' });
        try {
          await Promise.race([reading.promise, checking]);
          await expect(fresh.send('begin')).resolves.toMatchObject({
            sessionId: expect.any(String),
          });
        } finally {
          release.resolve();
          slowRead.mockRestore();
          await checking.catch(() => {});
        }
        // A result from before the opening must not supersede its newer revision.
        await expect(checking).rejects.toMatchObject({ reason: 'PROGRESS_CHANGED' });
      } finally {
        start.mockRestore();
        // Keep cancellation available until the active application is collected.
        try {
          await releasePreparationFixtures(ids);
        } finally {
          cancel.mockRestore();
          project.application = originalApplication;
          health.closeAllConnections();
          await new Promise<void>((resolve) => health.close(() => resolve()));
        }
      }
    },
    15000,
  );
  it('fences standalone preview status against in-flight and recorded workspace writers', async () => {
    const fresh = await freshStudy();
    const row = await store.get(fresh.id, principal.ownerId);
    const environmentId = row.environment_id!;
    const sandbox = await SandboxService.forOwner(principal);
    const sandboxStore = await SandboxStore.open();
    const applicationId = randomUUID();
    const writerId = randomUUID();
    const running = { id: applicationId, state: 'running' };
    const fence = () =>
      withLearningWorkspaceAccess(
        {
          ownerId: principal.ownerId,
          workspaceId: learningWorkspaceId(row.id),
          environmentIds: () => [environmentId],
          operations: ['command'],
        },
        () => sandbox.assertApplicationObservation(environmentId, 0, applicationId),
      );
    try {
      await pool.query(
        "INSERT INTO sandbox_commands(environment_id,id,request_fingerprint,purpose,result_json) VALUES ($1,$2,'fixture','application',$3)",
        [environmentId, applicationId, JSON.stringify(running)],
      );
      await expect(fence()).resolves.toBeUndefined();
      await sandboxStore.exclusive(environmentId, async () => {
        await expect(fence()).rejects.toMatchObject({ reason: 'ENVIRONMENT_BUSY' });
      });
      await pool.query(
        "INSERT INTO sandbox_commands(environment_id,id,request_fingerprint) VALUES ($1,$2,'writer')",
        [environmentId, writerId],
      );
      await expect(fence()).rejects.toMatchObject({ reason: 'WORKSPACE_COMMAND_ACTIVE' });
      await pool.query(
        'UPDATE sandbox_commands SET result_json=$3 WHERE environment_id=$1 AND id=$2',
        [environmentId, writerId, JSON.stringify({ state: 'exited' })],
      );
      await expect(fence()).resolves.toBeUndefined();
      await pool.query(
        "INSERT INTO sandbox_terminals(environment_id,id,state) VALUES ($1,$2,'running')",
        [environmentId, writerId],
      );
      await expect(fence()).rejects.toMatchObject({ reason: 'WORKSPACE_COMMAND_ACTIVE' });
    } finally {
      await pool.query('DELETE FROM sandbox_terminals WHERE environment_id=$1 AND id=$2', [
        environmentId,
        writerId,
      ]);
      await pool.query(
        'DELETE FROM sandbox_commands WHERE environment_id=$1 AND id=ANY($2::text[])',
        [environmentId, [applicationId, writerId]],
      );
      await releasePreparationFixtures([row.id]);
    }
  });

  it('does not dispatch an application reservation cancelled before provider startup', async () => {
    const fresh = await freshStudy();
    const row = await store.get(fresh.id, principal.ownerId);
    const environmentId = row.environment_id!;
    const appId = randomUUID();
    const service = await SandboxService.forOwner(principal);
    const scope = {
      ownerId: principal.ownerId,
      workspaceId: learningWorkspaceId(row.id),
      environmentIds: () => [environmentId],
      operations: ['preview', 'command'] as const,
    };
    const start = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'startCommand');
    try {
      const dispatch = await withLearningWorkspaceAccess(scope, () =>
        service.prepareApplicationCommand(environmentId, { requestId: appId, command: ':' }, 0),
      );
      expect(
        (await service.listCommands(environmentId)).find((entry) => entry.id === appId),
      ).toMatchObject({ purpose: 'application', state: 'unknown' });
      expect(start).not.toHaveBeenCalled();
      const cancelled = {
        id: appId,
        state: 'cancelled',
        stdout: '',
        stderr: '',
        exitCode: null,
        truncated: false,
      };
      await pool.query(
        'UPDATE sandbox_commands SET result_json=$3 WHERE environment_id=$1 AND id=$2',
        [environmentId, appId, JSON.stringify(cancelled)],
      );
      await expect(withLearningWorkspaceAccess(scope, dispatch)).resolves.toEqual(cancelled);
      expect(start).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
      await releasePreparationFixtures([fresh.id]);
    }
  }, 15000);

  it.each([
    { standalone: true, workspace: 'snapshot' },
    { standalone: false, workspace: 'snapshot' },
    { standalone: true, workspace: 'exclusive' },
  ] as const)(
    'uses the assessment resources through a real evaluation and quiz entry: $workspace, static page: $standalone',
    async ({ standalone, workspace }) => {
      const originalWorkspace = project.assessmentWorkspace;
      project.assessmentWorkspace = workspace;
      const originalApplication = project.application;
      const originalEvaluation = project.evaluations.greeting!;
      project.application = {
        title: 'Learner application',
        description: 'An interactive project.',
        argv: ['python3', 'greeting.py'],
        ...(standalone ? { frontendPath: 'index.html' } : {}),
        port: 8000,
        healthPath: '/',
      };
      project.evaluations.greeting = {
        cases: [
          {
            id: 'source-check',
            argv: [
              'python3',
              '-c',
              workspace === 'snapshot'
                ? "from pathlib import Path; p=Path('greeting.py'); assert p.read_bytes(); p.write_text('private test change'); print('ok')"
                : "from pathlib import Path; assert Path('exclusive-state').read_text() == 'fixture'; print('ok')",
            ],
            stdout: 'ok\n',
          },
        ],
      };
      const fresh = await freshStudy();
      const row = await store.get(fresh.id, principal.ownerId);
      const environmentId = row.environment_id!;
      const applicationId = randomUUID();
      const app = {
        id: applicationId,
        state: 'running',
        stdout: '',
        stderr: '',
        exitCode: null,
        truncated: false,
      };
      const applicationIds: string[] = [];
      const recordRun = async (id: string) => {
        const running = JSON.stringify({ ...app, id });
        await writeFile(join(mocked.root, environmentId, `.command-${id}`), running);
        await pool.query(
          "INSERT INTO sandbox_commands(environment_id,id,request_fingerprint,purpose,result_json) VALUES ($1,$2,'fixture','application',$3)",
          [environmentId, id, running],
        );
        applicationIds.push(id);
        return id;
      };
      const service = await SandboxService.forOwner(principal);
      const initialSource = await service.readText(environmentId, 'greeting.py');
      const cancel = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'cancelCommand')
        .mockImplementation(async (id, _operation, commandId) => {
          const path = join(mocked.root, id, `.command-${commandId}`);
          await writeFile(
            path,
            JSON.stringify({
              ...JSON.parse(await readFile(path, 'utf8')),
              state: 'cancelled',
              exitCode: -15,
            }),
          );
        });
      try {
        await writeFile(join(mocked.root, environmentId, 'exclusive-state'), 'fixture');
        row.state.position.stageIndex = 4;
        row.state.milestones[0]!.stageIndex = 4;
        await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
        await recordRun(applicationId);
        const before = await service.checkpoint(environmentId);
        await store.exclusive(row.id, () =>
          withLearningWorkspaceAccess(
            {
              ownerId: row.owner_id,
              workspaceId: learningWorkspaceId(row.id),
              environmentIds: () => [environmentId],
              operations: ['checkpoint'],
            },
            () => saveStudyCheckpoint(service, row, undefined, true),
          ),
        );
        expect((await service.checkpoint(environmentId))?.revision).toBe(
          (before?.revision ?? 0) + 1,
        );
        expect(await service.command(environmentId, applicationId)).toEqual(app);
        await fresh.send('evaluate');
        const pending = (await learningView(principal, fresh.id)).evaluation;
        expect(pending?.isolatedSources === true).toBe(workspace === 'snapshot');
        expect(cancel).toHaveBeenCalledTimes(workspace === 'snapshot' ? 0 : 1);
        // Even an exclusive assessment can release its process before the learner
        // leaves this step. Subsequent version checks must preserve the new run.
        await fresh.send('collect');
        const liveId = workspace === 'exclusive' ? await recordRun(randomUUID()) : applicationId;
        expect(
          (await store.get(fresh.id, principal.ownerId)).state.collected.greeting!.tests?.status,
        ).toBe('passed');
        const sourcePath = join(mocked.root, environmentId, 'greeting.py');
        await writeFile(sourcePath, initialSource + '\n# changed after the assessment\n');
        await expect(fresh.send('next')).rejects.toMatchObject({
          message: 'Files changed after testing. Test the current files first.',
          status: 409,
          reason: 'PBL_EXIT_TESTS_STALE',
        });
        await writeFile(sourcePath, initialSource);
        await fresh.send('next');
        expect((await store.get(fresh.id, principal.ownerId)).state.position.stageIndex).toBe(5);
        await commandStudy(principal, fresh.id, {
          id: randomUUID(),
          revision: (await store.get(fresh.id, principal.ownerId)).revision,
          type: 'quiz',
          answers: project.definition.milestones[0]!.quiz.map((question) => question.answer),
        });
        expect((await service.command(environmentId, liveId)).state).toBe('running');
        expect(cancel).toHaveBeenCalledTimes(workspace === 'snapshot' ? 0 : 1);
        expect(await service.readText(environmentId, 'greeting.py')).toBe(initialSource);
      } finally {
        cancel.mockRestore();
        project.assessmentWorkspace = originalWorkspace;
        project.application = originalApplication;
        project.evaluations.greeting = originalEvaluation;
        await pool.query('DELETE FROM sandbox_commands WHERE environment_id=$1 AND id=ANY($2)', [
          environmentId,
          applicationIds,
        ]);
        await releasePreparationFixtures([fresh.id]);
      }
    },
  );

  it('keeps a running application interactive throughout a teaching health check', async () => {
    const originalStudy = studyId,
      originalApplication = project.application;
    project.application = {
      title: 'Sample application',
      description: 'An interactive project.',
      argv: ['python3', 'greeting.py'],
      port: 8000,
      healthPath: '/',
    };
    const fresh = await freshStudy();
    studyId = fresh.id;
    const row = await store.get(studyId, principal.ownerId);
    const environmentId = row.environment_id!,
      appId = randomUUID();
    const running = {
      id: appId,
      state: 'running',
      stdout: '',
      stderr: '',
      exitCode: null,
      truncated: false,
    };
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const observe = async () => {
      entered.resolve();
      await release.promise;
      return JSON.stringify({ sourceHash: 'same', httpStatus: 200 });
    };
    const provider = E2BCompatibleSandboxProvider.prototype;
    const probe = vi.spyOn(provider, 'observeApplication').mockImplementation(observe);
    const start = vi
      .spyOn(provider, 'startCommand')
      .mockImplementation(async (id, _operation, input) => {
        const path = join(mocked.root, id, `.command-${input.id}`);
        await writeFile(path, JSON.stringify({ ...running, id: input.id }));
        const stdout = await observe();
        await writeFile(
          path,
          JSON.stringify({ ...running, id: input.id, state: 'exited', exitCode: 0, stdout }),
        );
      });
    try {
      await writeFile(
        join(mocked.root, environmentId, `.command-${appId}`),
        JSON.stringify(running),
      );
      await pool.query(
        "INSERT INTO sandbox_commands(environment_id,id,request_fingerprint,purpose,result_json) VALUES ($1,$2,'fixture','application',$3)",
        [environmentId, appId, JSON.stringify(running)],
      );
      await pool.query(
        "INSERT INTO pbl_v3_commands(study_id,id,stage_key,hash,result) VALUES ($1,$2,$3,'fixture',$4)",
        [
          row.id,
          `application:${appId}`,
          stageKey(row),
          JSON.stringify({
            environmentId,
            epoch: 0,
            commandId: appId,
            sourceHash: 'same',
            startedAt: new Date().toISOString(),
          }),
        ],
      );
      await runTools('Please check the application.', async (config) => {
        const checking = invoke(config, 'inspect_application');
        try {
          await Promise.race([entered.promise, checking]);
          const work = await workbenchView(principal, row.id, { passive: true });
          expect(work.applicationRuntime).toEqual({
            runId: appId,
            runState: 'running',
            sourceSequence: '0',
            launchPaused: false,
          });
          expect(work.commands).toEqual([]);
        } finally {
          release.resolve();
          await checking.catch(() => {});
        }
        const result = await checking;
        expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
          state: 'running',
          sourceChanged: false,
          httpStatus: 200,
        });
        expect(probe).toHaveBeenCalledOnce();
        expect(start).not.toHaveBeenCalled();
        // Workbench Stop can revoke the epoch while a teaching tool is awaiting HTTP.
        const sandbox = await SandboxService.forOwner(principal);
        probe.mockImplementationOnce(async () => {
          await sandbox.revokePreviews(environmentId);
          return JSON.stringify({ sourceHash: 'same', httpStatus: 200 });
        });
        await expect(invoke(config, 'inspect_application')).rejects.toMatchObject({
          reason: 'WORKSPACE_STOPPED',
        });
        await pool.query('UPDATE pbl_v3_studies SET evaluation=$2 WHERE id=$1', [
          row.id,
          JSON.stringify({
            id: randomUUID(),
            fingerprint: 'same',
            stageKey: stageKey(row),
            startedAt: new Date().toISOString(),
          }),
        ]);
        await expect(invoke(config, 'inspect_application')).rejects.toThrow(
          'Collect the current execution',
        );
        expect(probe).toHaveBeenCalledTimes(2);
      });
    } finally {
      release.resolve();
      start.mockRestore();
      probe.mockRestore();
      project.application = originalApplication;
      studyId = originalStudy;
      await pool.query('UPDATE pbl_v3_studies SET evaluation=NULL WHERE id=$1', [row.id]);
      await pool.query('DELETE FROM sandbox_commands WHERE environment_id=$1', [environmentId]);
      await releasePreparationFixtures([row.id]);
    }
  });
  it('gives each role read-only application diagnostics without shared chat or execution privileges', async () => {
    const originalStudy = studyId,
      originalApplication = project.application;
    const ids: string[] = [];
    project.application = {
      title: 'Learner application',
      description: 'An optional interactive artifact.',
      argv: ['python3', 'greeting.py'],
      port: 8000,
      healthPath: '/',
    };
    try {
      for (const index of [0, 2, 3, 6]) {
        const fresh = await freshStudy();
        ids.push(fresh.id);
        studyId = fresh.id;
        const row = await store.get(studyId, principal.ownerId);
        row.state.position.stageIndex = index;
        await store.transaction((db) => store.commit(db, row, { state: row.state, events: [] }));
        await runTools(
          'What is Open application? Please inspect its state; this is only a help request.',
          async (config) => {
            expect(config.systemPrompt).toContain('Learner application');
            expect(config.allowedToolNames.has('inspect_application')).toBe(true);
            expect(config.allowedToolNames.has('run_command')).toBe(false);
            const result = await invoke(config, 'inspect_application');
            expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
              state: 'stopped',
            });
            expect(config.allowedToolNames.has('read_file')).toBe(index !== 0);
          },
        );
        const after = await store.get(studyId, principal.ownerId);
        expect(after.state.position.stageIndex).toBe(index);
        expect(after.state.status).not.toBe('completed');
        expect(
          (
            await pool.query('SELECT id FROM sandbox_commands WHERE environment_id=$1', [
              after.environment_id,
            ])
          ).rows,
        ).toHaveLength(0);
      }
    } finally {
      studyId = originalStudy;
      project.application = originalApplication;
      await releasePreparationFixtures(ids);
    }
  }, 15000);
  it.each([
    ['https://app.example.com', undefined],
    ['http://127.0.0.1:3000', 'http://localhost:3000'],
  ])('renews only authenticated preview activity: %s, opened from %s', async (configured, page) => {
    const previousApplication = project.application;
    const env = {
      OPENMAIC_SECRET_KEY: 'test-only-secret-'.repeat(3),
      OPENMAIC_PREVIEW_GATEWAY_KEY: 'test-only-gateway-'.repeat(3),
      OPENMAIC_SANDBOX_PREVIEW_ORIGIN: 'https://{id}.preview-example.net',
      OPENMAIC_APP_ORIGIN: configured,
    };
    const previous = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    project.application = {
      title: 'Application',
      description: 'Try it',
      argv: ['python3', 'greeting.py'],
      port: 8000,
      healthPath: '/',
    };
    let id: string | undefined;
    try {
      const fresh = await freshStudy();
      id = fresh.id;
      const row = await store.get(id, principal.ownerId);
      const service = await SandboxService.forOwner(principal);
      // Leave 30 seconds on the signed grant, less than the provider's remaining minute.
      const clock = vi
        .spyOn(Date, 'now')
        .mockReturnValue(Date.now() - PREVIEW_GRANT_TTL_MS + 30_000);
      let old: URL;
      try {
        old = new URL(
          issuePreviewGrant({
            ownerId: principal.ownerId,
            environmentId: row.environment_id!,
            port: 8000,
            epoch: await service.workspaceEpoch(row.environment_id!),
            appOrigin: page,
          }).url,
        );
      } finally {
        clock.mockRestore();
      }
      const passive = await SandboxService.previewTarget(old.hash.slice(1), old.host);
      expect(passive.authorization).toBeUndefined();
      const document = await SandboxService.previewTarget(old.hash.slice(1), old.host, false, true);
      expect(document).toMatchObject({
        renewableDocument: true,
        expiresAt: passive.expiresAt,
        appOrigin: page ?? configured,
      });
      expect((await store.get(id, principal.ownerId)).last_used_at).toEqual(row.last_used_at);
      const active = await SandboxService.previewTarget(old.hash.slice(1), old.host, true);
      expect(active.expiresAt).toBeGreaterThan(passive.expiresAt);
      expect(active.authorization?.expiresAt).toBe(active.expiresAt);
      // The renewed grant still answers to the page that opened the preview.
      const next = await SandboxService.previewTarget(active.authorization!.ticket, old.host);
      expect(next.appOrigin).toBe(page ?? configured);
      expect(verifyPreviewGrant(active.authorization!.ticket, old.host)).toMatchObject({
        ownerId: principal.ownerId,
        environmentId: row.environment_id,
        port: 8000,
      });
      expect((await store.get(id, principal.ownerId)).revision).toBe(row.revision);
      await service.revokePreviews(row.environment_id!);
      await expect(
        SandboxService.previewTarget(active.authorization!.ticket, old.host, true),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      project.application = previousApplication;
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (id) await releasePreparationFixtures([id]);
    }
  });

  it.each([false, true])(
    'keeps an active application through periodic backup and quiesces it on idle (dirty: %s)',
    async (dirty) => {
      const fresh = await freshStudy(),
        row = await store.get(fresh.id, principal.ownerId);
      const commandId = randomUUID(),
        result = {
          id: commandId,
          state: 'running',
          stdout: '',
          stderr: '',
          exitCode: null,
          truncated: false,
        };
      const statusFile = join(mocked.root, row.environment_id!, `.command-${commandId}`);
      await writeFile(statusFile, JSON.stringify(result));
      await pool.query(
        `INSERT INTO sandbox_commands(environment_id,id,request_fingerprint,purpose,result_json,created_at) VALUES($1,$2,'fixture','application',$3,now()-interval '20 minutes')`,
        [row.environment_id, commandId, JSON.stringify(result)],
      );
      await pool.query(
        "UPDATE pbl_v3_studies SET workspace_dirty_at=CASE WHEN $2 THEN now()-interval '90 seconds' ELSE NULL END WHERE id=$1",
        [row.id, dirty],
      );
      const cancel = vi
        .spyOn(E2BCompatibleSandboxProvider.prototype, 'cancelCommand')
        .mockImplementation(async () => {
          await writeFile(
            statusFile,
            JSON.stringify({ ...result, state: 'cancelled', exitCode: -15 }),
          );
        });
      try {
        const read = vi.spyOn(E2BCompatibleSandboxProvider.prototype, 'readCommand');
        try {
          const workbench = await workbenchView(principal, row.id, { passive: true });
          expect(workbench.commands.some((entry) => entry.id === commandId)).toBe(false);
          expect(read.mock.calls.some((args) => args.includes(commandId))).toBe(false);
          expect(
            (
              await (await SandboxService.forOwner(principal)).listCommands(row.environment_id!)
            ).some((entry) => entry.id === commandId && entry.purpose === 'application'),
          ).toBe(true);
        } finally {
          read.mockRestore();
        }
        await maintainStudy(store, row.id, principal.ownerId);
        expect(cancel).not.toHaveBeenCalled();
        expect((await store.get(row.id, principal.ownerId)).checkpoint_failure).toBeNull();
        await ageStudy(row.id);
        await maintainStudy(store, row.id, principal.ownerId);
        expect(cancel).toHaveBeenCalled();
        expect(
          (await (await SandboxStore.open()).get(principal.ownerId, row.environment_id!)).state,
        ).toBe('destroyed');
      } finally {
        cancel.mockRestore();
        await releasePreparationFixtures([row.id]);
      }
    },
    15000,
  );

  it('records a finite recovery cycle when an idle application cannot confirm shutdown', async () => {
    const fresh = await freshStudy(),
      row = await store.get(fresh.id, principal.ownerId);
    await ageStudy(row.id);
    const stop = vi
      .spyOn(SandboxService.prototype, 'stopApplications')
      .mockRejectedValue(new Error('Unconfirmed application shutdown'));
    try {
      await maintainStudy(store, row.id, principal.ownerId);
      expect((await store.get(row.id, principal.ownerId)).checkpoint_failure).toMatchObject({
        stage: 'execution',
        firstIdleFailureAt: expect.any(String),
      });
    } finally {
      stop.mockRestore();
      await releasePreparationFixtures([row.id]);
    }
  });
  function enableStudyReset() {
    const previous = process.env.OPENMAIC_PBL_V3_PROGRESS_RESET;
    process.env.OPENMAIC_PBL_V3_PROGRESS_RESET = 'true';
    onTestFinished(() => {
      if (previous === undefined) delete process.env.OPENMAIC_PBL_V3_PROGRESS_RESET;
      else process.env.OPENMAIC_PBL_V3_PROGRESS_RESET = previous;
    });
  }

  it('waits for an admitted preparation and releases its environment on reset', async () => {
    enableStudyReset();
    const study = await unpreparedStudy();
    const startCreate = Promise.withResolvers<void>();
    const allowCreate = Promise.withResolvers<void>();
    const create = E2BCompatibleSandboxProvider.prototype.create;
    const paused = vi
      .spyOn(E2BCompatibleSandboxProvider.prototype, 'create')
      .mockImplementationOnce(async function (this: E2BCompatibleSandboxProvider, ...args) {
        startCreate.resolve();
        await allowCreate.promise;
        return create.apply(this, args);
      });
    onTestFinished(() => paused.mockRestore());
    const prepare = study.send('prepare');
    await startCreate.promise;
    const admission = vi.spyOn(LearningStore.prototype, 'waitForExclusive');
    onTestFinished(() => admission.mockRestore());
    const reset = resetStudy(principal, study.id);
    try {
      await vi.waitFor(() =>
        expect(admission).toHaveBeenCalledWith(study.id, expect.any(Function)),
      );
    } finally {
      allowCreate.resolve();
      await Promise.all([prepare, reset]);
    }
    const envs = await pool.query(
      'SELECT state FROM sandbox_environments WHERE owner_id=$1 AND workspace_id=$2',
      [principal.ownerId, learningWorkspaceId(study.id)],
    );
    expect(envs.rows).toEqual([{ state: 'destroyed' }]);
    await expect(store.get(study.id, principal.ownerId)).rejects.toMatchObject({ status: 404 });
  });

  it('retires a reset study for every tab while preserving evidence and a fresh scene slot', async () => {
    enableStudyReset();
    const first = await freshStudy();
    const row = await store.get(first.id, principal.ownerId);
    const counts = async () =>
      (await pool.query('SELECT count(*) FROM pbl_v3_events WHERE study_id=$1', [row.id])).rows[0]
        .count;
    const evidence = await counts();
    await store.completeOnboarding(row.id, principal.ownerId);
    process.env.OPENMAIC_PBL_V3_PROGRESS_RESET = 'false';
    await expect(resetStudy(principal, row.id)).rejects.toMatchObject({ status: 404 });
    process.env.OPENMAIC_PBL_V3_PROGRESS_RESET = 'true';
    await expect(
      resetStudy({ ...principal, ownerId: 'another-owner' }, row.id),
    ).rejects.toMatchObject({ status: 404 });
    // Simulate a provider error after retirement. Maintenance must still reclaim the resource.
    vi.spyOn(SandboxService.prototype, 'destroy').mockRejectedValueOnce(
      new Error('release deferred'),
    );
    try {
      await expect(resetStudy(principal, row.id)).resolves.toEqual({ reset: true });
    } finally {
      vi.mocked(SandboxService.prototype.destroy).mockRestore();
    }
    const creates = mocked.creates.length;
    for (const revision of [row.revision, row.revision + 1])
      await expect(
        commandStudy(principal, row.id, { type: 'prepare', id: randomUUID(), revision }),
      ).rejects.toMatchObject({ status: 404 });
    await expect(learningView(principal, row.id)).rejects.toMatchObject({ status: 404 });
    await expect(workbenchView(principal, row.id)).rejects.toMatchObject({ status: 404 });
    await expect(store.recordActivity(row.id, principal.ownerId)).rejects.toMatchObject({
      status: 404,
    });
    await expect(store.completeOnboarding(row.id, principal.ownerId)).rejects.toMatchObject({
      status: 404,
    });
    expect(mocked.creates).toHaveLength(creates);
    await maintainStudy(store, row.id, principal.ownerId, row.environment_id!);
    expect(
      (await (await SandboxStore.open()).get(principal.ownerId, row.environment_id!))?.state,
    ).toBe('destroyed');
    expect(await counts()).toBe(evidence);
    expect(await store.hasSeenOnboarding(principal.ownerId)).toBe(true);
    const next = await store.create(
      {
        ownerId: principal.ownerId,
        stageId: row.stage_id,
        sceneId: row.scene_id,
        projectId: project.ref.id,
        version: project.ref.version,
      },
      startOrchestration(project.definition),
    );
    expect(next.id).not.toBe(row.id);
    await commandStudy(principal, next.id, {
      type: 'prepare',
      id: randomUUID(),
      revision: next.revision,
    });
    await expect(resetStudy(principal, row.id)).rejects.toMatchObject({ status: 404 });
    expect((await store.get(next.id, principal.ownerId)).environment_id).toBeTruthy();
    await releasePreparationFixtures([next.id]);
  });
});

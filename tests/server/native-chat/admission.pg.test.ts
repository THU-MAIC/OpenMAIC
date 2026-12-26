import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { beforeAll, beforeEach, afterAll, describe, it, expect, vi } from 'vitest';
import { DocumentNotFoundError } from '@openmaic/storage';
import { customAgentSchema } from '@/lib/orchestration/registry/schema';
import { CommandKeyReusedError } from '@/lib/persistence/runtime-commands';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { createOwnerAgent, updateOwnerAgent } from '@/lib/server/agents/store';
import { authorizeCourseRead } from '@/lib/server/courses/access';
import { languageModelFor } from '@/lib/server/model-config/llm';
import { startClassroomTurn, controlClassroomTurn } from '@/lib/server/native-chat/admission';
import { admitClassroomCommand } from '@/lib/server/native-chat/run-classroom';
import { inspectTurn } from '@/lib/server/native-chat/turn-control';
import {
  type Provider,
  interrupt,
  lockedTurn,
  Unavailable,
} from '@/lib/server/native-chat/turn-log';
import type { Selection } from '@/lib/server/native-chat/turn-material';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';

const { model, stream, searchWeb } = vi.hoisted(() => ({
  model: vi.fn(),
  stream: vi.fn(),
  searchWeb: vi.fn(),
}));
vi.mock('@/lib/server/resolve-model', () => ({ resolveModel: model }));
vi.mock('@/lib/ai/llm', () => ({ streamLLM: stream }));
vi.mock('@/lib/server/web-search-config', () => ({
  resolveClassroomWebSearchConfig: async () => ({ providerId: 'test', apiKey: 'test-key' }),
}));
vi.mock('@/lib/server/web-fetch-config', () => ({ resolveWebFetchCapability: async () => null }));
vi.mock('@/lib/web-search', () => ({ searchWeb }));
// What happens when a course can no longer be read, at the moment a test chooses.
vi.mock('@/lib/server/courses/access', async (original) => {
  const access = await original<typeof import('@/lib/server/courses/access')>();
  return { ...access, authorizeCourseRead: vi.fn(access.authorizeCourseRead) };
});

const url = process.env.PG_CONTRACT_URL;
const schema = 'admission_' + randomUUID().replaceAll('-', '');
const author = 'user:author';
const principal = {
  ownerId: 'user:student',
  kind: 'user' as const,
  channel: 'web',
  roles: new Set<string>(),
  assurance: 'verified' as const,
};
const agent = (persona: string) =>
  customAgentSchema.parse({
    id: 'mine',
    name: 'Tutor',
    role: 'teacher',
    avatar: '',
    color: '#123456',
    priority: 1,
    allowedActions: [],
    persona,
  });
const text = () => ({
  id: randomUUID(),
  events: [
    { type: 'agent_start' as const, data: { agentId: 'mine', agentName: 'Tutor', messageId: 'm' } },
    { type: 'text' as const, messageId: 'm', offset: 0, text: 'seen hidden' },
  ],
});
describe.skipIf(!url)('Native classroom admission', () => {
  let admin: Pool, db: Pool, provider: Provider, stageId: string, selection: Selection;
  let readable: () => Promise<string[]>;
  const command = () => ({
    stageId,
    commandId: randomUUID(),
    controllerId: 'page',
    question: 'Why?',
    selection,
  });
  const start = async (input = command()) => {
    const a = await startClassroomTurn(provider, principal, input, 600000);
    if (a.duplicate || !a.material) throw Error('missing execution');
    const scope = { stageId, learnerKey: principal.ownerId, instanceId: a.id };
    return { a, scope };
  };
  const replace = () => ({
    type: 'replace' as const,
    commandId: randomUUID(),
    controllerId: 'page',
    turnSeq: 0,
    controlSeq: 0,
    position: null,
    question: 'Next?',
    selection,
  });
  beforeAll(async () => {
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.mocked(authorizeCourseRead).mockImplementation(async (_db, reader, id) => {
      expect(reader.ownerId).toBe(principal.ownerId);
      if (!(await readable()).includes(id)) throw new DocumentNotFoundError(id, 'no such course');
      return { owned: false };
    });
    admin = new Pool({ connectionString: url });
    await admin.query('CREATE SCHEMA ' + schema);
    db = new Pool({ connectionString: url, options: '-c search_path=' + schema });
    provider = await getServerPersistenceProvider(schema, () => db);
    await createOwnerAgent(db, author, agent('private'));
  });
  afterAll(async () => {
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    stageId = randomUUID();
    readable = async () => [stageId];
    selection = { sceneId: stageId + '-scene', agents: [{ source: 'builtin', id: 'default-1' }] };
    await storeFor(db, author).saveDocument(courseDocument(stageId, 'initial'));
  });
  // inspectTurn itself repairs expired executions. Read the committed tail directly.
  const tail = async () => {
    const { rows } = await db.query(
      `SELECT r.data->'payload' AS payload FROM runtime_records r
       JOIN runtime_sessions s ON s.id=r.session_id
       WHERE s.stage_id=$1 AND s.learner_key=$2 ORDER BY r.seq DESC LIMIT 1`,
      [stageId, principal.ownerId],
    );
    return rows[0].payload;
  };
  const saveRoster = async (roster: unknown) => {
    const doc = courseDocument(stageId);
    // Stage metadata can contain a roster that was never structurally validated.
    Object.assign(doc.stage, { generatedAgentConfigs: roster });
    await storeFor(db, author).saveDocument(doc);
  };
  const tutor = {
    id: 'tutor',
    name: 'Tutor',
    role: 'teacher',
    persona: '',
    avatar: '',
    color: '#123456',
    priority: 1,
  };
  it('rejects an incomplete selected role before replacing A and reuses the key after repair', async () => {
    const { a, scope } = await start();
    const before = await inspectTurn(provider, scope);
    selection.agents = [{ source: 'course', id: tutor.id }];
    const b = replace();
    const run = () => controlClassroomTurn(provider, principal, a.id, b);
    for (const roster of [
      [{ id: tutor.id }],
      [{ ...tutor, name: ' ' }],
      [{ ...tutor, role: 42 }],
      [{ ...tutor, persona: null }],
      [{ ...tutor, priority: 'high' }],
      [tutor, tutor],
      {},
    ]) {
      await saveRoster(roster);
      await expect(run()).rejects.toThrow(Unavailable);
    }
    expect(await inspectTurn(provider, scope)).toEqual(before);
    expect((await a.append(text(), new AbortController().signal)).status).toBe('committed');
    await saveRoster([null, { id: 'unused' }, tutor]);
    const next = await run();
    expect(next.duplicate).toBe(false);
    expect(next.material?.agents[0]).toMatchObject(tutor);
  });
  it('commits the interruption before refusing a writer that expired during authorization', async () => {
    const input = command();
    let calls = 0;
    readable = async () => {
      if (++calls === 3) await db.query('SELECT pg_sleep(0.02)');
      return [stageId];
    };
    const run = () => startClassroomTurn(provider, principal, input, 5);
    await expect(run()).rejects.toThrow(Unavailable);
    expect(await tail()).toMatchObject({ type: 'interrupted', state: { status: 'interrupted' } });
    expect(await run()).toMatchObject({ duplicate: true, material: undefined });
  });
  it.each([false, true])(
    'preserves a post-commit host failure (course deleted: %s)',
    async (deleted) => {
      const offline = Error('database offline');
      const input = command();
      let calls = 0;
      readable = async () => {
        if (++calls === 3) {
          if (deleted) await storeFor(db, author).deleteDocument(stageId);
          throw offline;
        }
        return [stageId];
      };
      const run = () => startClassroomTurn(provider, principal, input);
      await expect(run()).rejects.toBe(offline);
      if (!deleted) {
        expect(await tail()).toMatchObject({ type: 'interrupted' });
        expect(await run()).toMatchObject({ duplicate: true, material: undefined });
      }
    },
  );
  it('grants one execution and replays only the receipt even after removing the page', async () => {
    const input = command();
    const reserveGeneration = vi.fn(async () => {});
    const run = () => startClassroomTurn({ ...provider, reserveGeneration }, principal, input);
    const results = await Promise.all([run(), run()]);
    expect(reserveGeneration).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.material)).toHaveLength(1);
    expect(results[0].id).toBe(results[1].id);
    await storeFor(db, author).deleteScene(stageId, selection.sceneId);
    const duplicate = await run();
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.material).toBeUndefined();
    expect(duplicate).not.toHaveProperty('append');
    await expect(
      startClassroomTurn(provider, principal, {
        ...input,
        selection: { ...selection, sceneId: 'another' },
      }),
    ).rejects.toThrow(CommandKeyReusedError);
    readable = async () => [];
    await expect(run()).rejects.toThrow(DocumentNotFoundError);
  });
  it('keeps A writable across a stale course and a capacity refusal, then lets B win once', async () => {
    const { a } = await start();
    const b = replace();
    let calls = 0;
    readable = async () => {
      if (++calls === 2) await storeFor(db, author).renameStage(stageId, { name: 'updated' });
      return [stageId];
    };
    const run = (p = provider) => controlClassroomTurn(p, principal, a.id, b);
    await expect(run()).rejects.toThrow(Unavailable);
    await expect(
      run({
        ...provider,
        reserveGeneration: async () => {
          throw Error('full');
        },
      }),
    ).rejects.toThrow('full');
    expect((await a.append(text(), new AbortController().signal)).status).toBe('committed');
    const next = await run();
    expect(next.material?.document.stage.name).toBe('updated');
    expect(a.material?.document.stage.name).toBe('initial');
    expect((await a.append(text(), new AbortController().signal)).status).toBe('revoked');
    expect((await run()).writer).toBeUndefined();
  });
  it('interrupts only the unissued execution when access disappears after commit', async () => {
    const { a, scope } = await start();
    const b = replace();
    let calls = 0;
    readable = async () => (++calls < 3 ? [stageId] : []);
    const run = () => controlClassroomTurn(provider, principal, a.id, b);
    await expect(run()).rejects.toThrow(DocumentNotFoundError);
    expect((await inspectTurn(provider, scope)).status).toBe('interrupted');
    await expect(run()).rejects.toThrow(DocumentNotFoundError);
    readable = async () => {
      throw Error('database offline');
    };
    await expect(run()).rejects.toThrow('database offline');
    readable = async () => [stageId];
    expect(await run()).toMatchObject({ duplicate: true, material: undefined });
  });
  it('resolves only the student’s own agent and resumes the original scene with current content', async () => {
    selection.agents.unshift({ source: 'own', id: 'mine' });
    const input = command();
    await expect(start(input)).rejects.toThrow(Unavailable);
    await createOwnerAgent(db, principal.ownerId, agent('one'));
    let calls = 0;
    readable = async () => {
      if (++calls === 2) await updateOwnerAgent(db, principal.ownerId, agent('two'));
      return [stageId];
    };
    await expect(start(input)).rejects.toThrow(Unavailable);
    const { a, scope } = await start(input);
    expect(a.material?.agents.map((x) => x.persona)[0]).toBe('two');
    const out = await a.append(text(), new AbortController().signal);
    if (out.status !== 'committed') throw Error('missing output');
    const position = { seq: out.seq, event: 1, offset: 4 };
    await controlClassroomTurn(provider, principal, a.id, {
      type: 'progress',
      turnSeq: 0,
      controlSeq: 0,
      controllerId: 'page',
      commandId: randomUUID(),
      position,
    });
    await provider.withTransaction(async (tx) => interrupt(tx, await lockedTurn(tx, scope)));
    const state = await inspectTurn(provider, scope);
    const resume = {
      type: 'continue' as const,
      controllerId: 'second',
      turnSeq: 0,
      controlSeq: state.controlSeq,
      commandId: randomUUID(),
    };
    const run = () => controlClassroomTurn(provider, principal, a.id, resume);
    await storeFor(db, author).deleteScene(stageId, selection.sceneId);
    await expect(run()).rejects.toThrow(Unavailable);
    expect((await inspectTurn(provider, scope)).status).toBe('interrupted');
    const doc = courseDocument(stageId);
    doc.scenes[0].title = 'revised';
    await storeFor(db, author).saveDocument(doc);
    await updateOwnerAgent(db, principal.ownerId, agent('three'));
    const current = await run();
    expect(current.material?.agents[0].persona).toBe('three');
    expect(current.material?.scene.title).toBe('revised');
    const history = await current.writer!.readHistory(
      {
        languageModel: { provider: 'test.provider', modelId: 'offline' } as never,
        thinkingConfig: { mode: 'disabled', enabled: false },
      },
      new AbortController().signal,
    );
    expect(
      history.messages.map((m) => (m.parts[0].type === 'text' ? m.parts[0].text : '')),
    ).toEqual(['Why?', 'seen']);
    expect((await run()).material).toBeUndefined();
  });

  it('keeps the replacement source across takeover and resume without falling back to a built-in', async () => {
    const { a, scope } = await start();
    const save = (persona: string) => saveRoster([{ ...tutor, id: 'default-1', persona }]);
    await save('course-only');
    const b = replace();
    b.selection = { ...selection, agents: [{ source: 'course', id: 'default-1' }] };
    const result = await controlClassroomTurn(provider, principal, a.id, b);
    expect(result.material?.agents[0].persona).toBe('course-only');
    await expect(
      controlClassroomTurn(provider, principal, a.id, { ...b, selection }),
    ).rejects.toThrow(CommandKeyReusedError);
    const resume = async () => {
      const { turnSeq, controlSeq } = await inspectTurn(provider, scope);
      return controlClassroomTurn(provider, principal, a.id, {
        commandId: randomUUID(),
        controllerId: 'second',
        type: 'continue',
        turnSeq,
        controlSeq,
      });
    };
    await saveRoster([]);
    const takeover = await resume();
    expect(takeover.writer).toBeUndefined();
    expect(takeover.material).toBeUndefined();
    await provider.withTransaction(async (tx) => interrupt(tx, await lockedTurn(tx, scope)));
    await expect(resume()).rejects.toThrow(Unavailable);
    await saveRoster([{ id: 'default-1' }]);
    await expect(resume()).rejects.toThrow(Unavailable);
    expect((await tail()).state.status).toBe('interrupted');
    await save('updated-course-only');
    expect((await resume()).material?.agents[0].persona).toBe('updated-course-only');
    const { rows } = await db.query(
      "SELECT data FROM runtime_records WHERE session_id LIKE '%'||$1",
      [a.id],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain('course-only');
  });
  it.each([false, true])(
    'protects a newer execution during the final access check (host failure: %s)',
    async (failed) => {
      const offline = Error('database offline');
      const { a, scope } = await start();
      let calls = 0;
      readable = async () => {
        if (++calls === 3) {
          const { turnSeq, controlSeq } = await inspectTurn(provider, scope);
          const c = await controlClassroomTurn(provider, principal, a.id, {
            ...replace(),
            turnSeq,
            controlSeq,
          });
          expect(c.writer).toBeDefined();
          if (failed) throw offline;
        }
        return [stageId];
      };
      const b = replace();
      const result = controlClassroomTurn(provider, principal, a.id, b);
      if (failed) await expect(result).rejects.toBe(offline);
      else await expect(result).rejects.toThrow(Unavailable);
      expect((await inspectTurn(provider, scope)).status).toBe('running');
      expect((await controlClassroomTurn(provider, principal, a.id, b)).duplicate).toBe(true);
    },
  );
  describe('host execution', () => {
    const host = (shutdown = new AbortController().signal) => ({
      shutdown,
      workspaceId: 'classroom',
      timeoutMs: 15000,
    });
    const launch = (input = command(), h = host(), p = provider) =>
      admitClassroomCommand(p, principal, { start: input }, h);
    const runFor = (id: string, control: Parameters<typeof controlClassroomTurn>[3]) =>
      admitClassroomCommand(provider, principal, { instanceId: id, control }, host());
    beforeEach(() => {
      model.mockReset().mockResolvedValue({
        model: { provider: 'test.provider', modelId: 'offline' },
        providerId: 'test',
        apiKey: 'offline',
      });
      stream.mockReset();
    });

    const local = {
      providerId: 'local',
      providerSource: 'deployment',
      presetId: 'openai-compatible',
      registryId: 'openai',
      baseUrl: 'https://llm.example.com/v1',
      customBaseUrl: true,
      modelId: 'llama3.3',
    } as const;

    it('propagates a required key refusal before admitting the turn', async () => {
      model.mockImplementationOnce(() => languageModelFor({ ...local, presetId: 'openai' }));
      await expect(launch()).rejects.toMatchObject({ code: 'MISSING_API_KEY' });
      expect(stream).not.toHaveBeenCalled();
    });

    it('runs the winner once with a keyless model, server tools and a shared receipt', async () => {
      model.mockResolvedValueOnce(await languageModelFor(local));
      const input = command();
      let directors = 0,
        children = 0;
      stream.mockImplementation((_params, source) => {
        const director = source === 'pi-chat-director';
        const delegate = director && ++directors === 1;
        const search = !director && ++children === 1;
        return {
          fullStream: (async function* () {
            if (director || search)
              yield {
                type: 'tool-call',
                toolCallId: randomUUID(),
                toolName: search ? 'web_search' : delegate ? 'call_agent' : 'cue_user',
                input: search
                  ? { query: 'classroom query' }
                  : delegate
                    ? { agentId: 'default-1', instruction: 'Explain' }
                    : {},
              };
            else yield { type: 'text-delta', text: 'The explanation' };
            yield {
              type: 'finish',
              finishReason: director || search ? 'tool-calls' : 'stop',
              totalUsage: { inputTokens: 0, outputTokens: 0 },
            };
          })(),
          usage: new Promise(() => {}),
        };
      });
      searchWeb.mockResolvedValue({
        sources: [
          {
            url: 'https://example.org/a',
            title: 'unplayed title',
            content: 'private excerpt',
            score: 1,
          },
        ],
      });
      const { receipt, run } = await launch(input);
      expect(receipt).toEqual({ id: expect.any(String), seq: 1, duplicate: false });
      expect(stream).not.toHaveBeenCalled();
      expect(model).toHaveBeenCalledWith({
        workspaceId: 'classroom',
        stage: 'chat-adapter',
        requireToolCalling: true,
      });
      const pending = run!();
      expect(run!()).toBe(pending);
      await pending;
      expect(searchWeb).toHaveBeenCalledTimes(1);
      expect(await tail()).toMatchObject({ state: { status: 'generated' } });
      const rows = await db.query(
        'SELECT r.data FROM runtime_records r JOIN runtime_sessions s ON s.id=r.session_id WHERE s.stage_id=$1',
        [stageId],
      );
      expect(JSON.stringify(rows.rows)).toContain('The explanation');
      expect(JSON.stringify(rows.rows)).not.toMatch(
        /private excerpt|unplayed title|classroom query|test-key/,
      );
      expect(await launch(input)).toEqual({ receipt: { ...receipt, duplicate: true } });
      expect(model).toHaveBeenCalledTimes(1);
      expect(directors).toBe(2);
      expect(children).toBe(2);
    });

    it('refuses missing configuration before replacing A and accepts the repaired retry once', async () => {
      const { a, scope } = await start();
      const before = await inspectTurn(provider, scope);
      const b = replace();
      model.mockRejectedValueOnce(Error('slot unavailable'));
      await expect(runFor(a.id, b)).rejects.toThrow('slot unavailable');
      expect(await inspectTurn(provider, scope)).toEqual(before);
      expect((await a.append(text(), new AbortController().signal)).status).toBe('committed');
      expect((await runFor(a.id, b)).run).toBeDefined();
      expect((await runFor(a.id, b)).run).toBeUndefined();
      expect(model).toHaveBeenCalledTimes(2);
    });

    it.each(['stop', 'replace', 'resume'] as const)(
      'a late failure cannot interrupt a %s',
      async (action) => {
        const { receipt, run } = await launch();
        const scope = { stageId, instanceId: receipt.id, learnerKey: principal.ownerId };
        const base = { controllerId: 'page', turnSeq: 0, controlSeq: 0, commandId: randomUUID() };
        if (action === 'stop')
          expect(
            (await runFor(receipt.id, { ...base, type: 'stop', position: null })).run,
          ).toBeUndefined();
        if (action === 'replace') await runFor(receipt.id, replace());
        if (action === 'resume') {
          await provider.withTransaction(async (tx) => interrupt(tx, await lockedTurn(tx, scope)));
          await runFor(receipt.id, {
            ...base,
            type: 'continue',
            controlSeq: (await inspectTurn(provider, scope)).controlSeq,
          });
        }
        const current = await inspectTurn(provider, scope);
        await expect(run!()).rejects.toThrow(Unavailable);
        expect(await inspectTurn(provider, scope)).toEqual(current);
        expect(stream).not.toHaveBeenCalled();
      },
    );

    it.each(['model', 'access', 'shutdown', 'expiry'] as const)(
      'interrupts its own execution on %s',
      async (reason) => {
        const controller = new AbortController();
        const { run } = await launch(command(), host(controller.signal));
        if (reason === 'access') readable = async () => [];
        if (reason === 'shutdown') controller.abort(Error('host shutdown'));
        if (reason === 'expiry')
          await db.query(
            `UPDATE runtime_records r SET data=jsonb_set(r.data,'{payload,state,activeAt}','0')
        FROM runtime_sessions s WHERE s.id=r.session_id AND s.stage_id=$1`,
            [stageId],
          );
        stream.mockImplementation(() => {
          throw Error('model unavailable');
        });
        await expect(run!()).rejects.toThrow();
        expect(await tail()).toMatchObject({
          type: 'interrupted',
          state: { status: 'interrupted' },
        });
        if (reason === 'model') expect(stream).toHaveBeenCalled();
        else expect(stream).not.toHaveBeenCalled();
      },
    );

    it('retains the shutdown reason if marking interruption fails', async () => {
      const controller = new AbortController();
      const p = { ...provider };
      const { run } = await launch(command(), host(controller.signal), p);
      const cause = Error('host stopped');
      controller.abort(cause);
      p.withTransaction = vi.fn().mockRejectedValue(Error('storage offline'));
      await expect(run!()).rejects.toBe(cause);
      expect(p.withTransaction).toHaveBeenCalledOnce();
    });
  });
});

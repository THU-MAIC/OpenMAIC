import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as log from '@/lib/persistence/native-chat-log';
import { executeNativeTurn } from '@/lib/server/native-chat/execute-turn';
import { getBuiltInAgent } from '@/lib/orchestration/registry/built-in';
import { claimOwner } from '@/lib/persistence/owner-claims';
import {
  getServerPersistenceProvider,
  type ServerPersistenceProvider,
} from '@/lib/persistence/server-provider';
import type { TurnEvent } from '@/lib/server/native-chat/events';
import { acceptFirstTurn } from '@/lib/server/native-chat/first-turn';
import { controlTurn, inspectTurn } from '@/lib/server/native-chat/turn-control';
import type { Position, Scope } from '@/lib/server/native-chat/turn-log';
import type { outputWriter } from '@/lib/server/native-chat/turn-writer';
import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';

const contractUrl = process.env.PG_CONTRACT_URL;
const schema = 'revealed_history_' + randomUUID().replaceAll('-', '');
const author = 'user:author';
const source = { agentId: 'teacher', messageId: 'm' };
const start: TurnEvent = { type: 'agent_start', data: { ...source, agentName: 'Teacher' } };
const text = (text: string, offset = 0): TurnEvent => ({
  type: 'text',
  messageId: 'm',
  text,
  offset,
});
const { stream, search, fetchPage } = vi.hoisted(() => ({
  stream: vi.fn(),
  search: vi.fn(),
  fetchPage: vi.fn(),
}));
vi.mock('@/lib/web-search', () => ({ searchWeb: search }));
vi.mock('@/lib/web-fetch/registry', async (original) => ({
  ...(await original<typeof import('@/lib/web-fetch/registry')>()),
  getWebFetchProvider: () => ({ hosted: false, extract: fetchPage }),
}));
vi.mock('@/lib/ai/llm', () => ({ streamLLM: stream }));
const model = {
  languageModel: { provider: 'test.provider', modelId: 'offline' } as never,
  thinkingConfig: { mode: 'disabled' as const, enabled: false },
};
type Writer = ReturnType<typeof outputWriter>;
const history = (w: Writer) => w.readHistory(model, new AbortController().signal);
const texts = async (w: Writer) =>
  (await history(w)).messages.map((m) => (m.parts[0].type === 'text' ? m.parts[0].text : ''));
const question = 'Why?';
const next = 'When?';
function summary(text = 'SEALED_SUMMARY', finishReason: 'stop' | 'length' = 'stop') {
  return {
    fullStream: (async function* () {
      yield { type: 'text-delta', text };
      yield {
        type: 'finish',
        finishReason,
        totalUsage: { inputTokens: 0, outputTokens: 0 },
      };
    })(),
    usage: new Promise(() => {}),
  };
}

async function append(writer: ReturnType<typeof outputWriter>, ...events: TurnEvent[]) {
  const result = await writer.append({ id: randomUUID(), events }, new AbortController().signal);
  if (result.status !== 'committed') throw new Error(result.status);
  return result.seq;
}

describe.skipIf(!contractUrl)('Native revealed history on PostgreSQL', () => {
  let admin: Pool;
  let db: Pool;
  let provider: ServerPersistenceProvider;
  let scope: Scope;

  beforeAll(async () => {
    admin = new Pool({ connectionString: contractUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    db = new Pool({ connectionString: contractUrl, options: `-c search_path=${schema}` });
    vi.stubEnv('ASSET_S3_BUCKET', '');
    provider = await getServerPersistenceProvider(schema, () => db);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  beforeEach(async () => {
    stream.mockReset().mockImplementation(() => summary());
    scope = { stageId: randomUUID(), learnerKey: 'anon:' + randomUUID(), instanceId: randomUUID() };
    await storeFor(db, author).saveDocument(courseDocument(scope.stageId));
  });

  async function begin(lease = 30000) {
    const command = { ...scope, commandId: randomUUID(), question: 'Why?', controllerId: 'A' };
    const first = await acceptFirstTurn(provider, command, lease);
    if (first.duplicate) throw new Error('Expected fresh acceptance');
    scope.instanceId = first.id;
    return first;
  }

  const inspect = () => inspectTurn(provider, scope);
  const control = (command: Parameters<typeof controlTurn>[2]) =>
    controlTurn(provider, scope, command);
  async function from(controllerId: string) {
    const { turnSeq, controlSeq } = await inspect();
    return { turnSeq, controlSeq, controllerId, commandId: randomUUID() };
  }
  async function replace(position: Position | null, controller = 'A') {
    return control({ ...(await from(controller)), type: 'replace', position, question: 'When?' });
  }

  it('freezes each execution separately even when a resumed agent reuses a message ID', async () => {
    const first = await begin();
    const original = await inspect();
    const seq = await append(first, start, text('甲乙'));
    await control({
      ...(await from('A')),
      type: 'progress',
      position: { seq, event: 1, offset: 1 },
    });
    expect(await texts(first)).toEqual([question]);

    const account = { ...scope, learnerKey: 'user:alice' };
    await claimOwner(scope.learnerKey, account.learnerKey, { provider });
    await expect(texts(first)).rejects.toThrow();
    scope = account;
    expect((await inspect()).status).toBe('interrupted');
    const resume = { ...(await from('B')), type: 'continue' as const };
    const resumed = await control(resume);
    expect(await control(resume)).toEqual({
      id: scope.instanceId,
      seq: resumed.seq,
      duplicate: true,
    });
    const before = [question, '甲'];
    expect(await texts(resumed.writer!)).toEqual(before);

    const current = await inspect();
    expect(current.executionId).not.toBe(original.executionId);
    // A late update from the previous execution cannot advance its frozen prefix.
    const progress = { ...(await from('B')), type: 'progress' as const };
    await expect(
      control({ ...progress, position: { seq, event: 1, offset: 2 } }),
    ).rejects.toThrow();
    await control({ ...progress, position: { seq, event: 1, offset: 1 } });
    const last = await append(resumed.writer!, start, text('丙丁'));
    const second = await replace({ seq: last, event: 1, offset: 1 }, 'B');
    await expect(texts(resumed.writer!)).rejects.toThrow();
    expect(await texts(second.writer!)).toEqual([...before, '丙', next]);
  });

  it('keeps one source through handoffs, a page boundary and a stop on the old page', async () => {
    const first = await begin();
    await append(first, start, text('A'));
    for (const id of ['B', 'C']) {
      const handoff = await control({ ...(await from(id)), type: 'continue' });
      expect(handoff.writer).toBeUndefined();
    }
    for (let i = 0; i < 61; i++) expect(await first.heartbeat()).toBe(true);
    const seq = await append(first, text('😀B', 1));
    expect(seq).toBeGreaterThan(63);
    const position = { seq, event: 0, offset: 2 };
    await control({ ...(await from('C')), type: 'stop', position });
    await expect(texts(first)).rejects.toThrow();
    const second = await replace(position, 'D');
    expect(await texts(second.writer!)).toEqual([question, 'A😀', next]);
    const ref = (await inspect()).historySeq;
    expect(ref).toBeGreaterThan(second.writer!.acceptedSeq);
    const third = await replace(null, 'D');
    expect(await texts(third.writer!)).toEqual([question, 'A😀', next, next]);
    expect((await inspect()).historySeq).toBe(ref);
    expect(stream).not.toHaveBeenCalled();
  });

  it.each([1, 65])('reveals the same first character across %i output groups', async (groups) => {
    const first = await begin();
    const reply = '甲' + '乙'.repeat(64);
    const seq = await append(first, start, text(groups === 1 ? reply : reply[0]));
    for (let i = 1; i < groups; i++) await append(first, text(reply[i], i));
    const second = await replace({ seq, event: 1, offset: 1 });
    expect(second.writer!.acceptedSeq).toBe(groups + 1);
    expect(await texts(second.writer!)).toEqual([question, '甲', next]);
  });

  it('omits action payloads and the next speaker in the same output group', async () => {
    const first = await begin();
    const seq = await append(
      first,
      start,
      {
        type: 'action',
        data: { ...source, actionId: 'a', actionName: 'draw', params: { text: 'private' } },
      },
      text('shown hidden'),
      { type: 'agent_end', data: source },
      { type: 'agent_start', data: { agentId: 'peer', agentName: 'Peer', messageId: 'b' } },
      { type: 'text', messageId: 'b', offset: 0, text: 'not played' },
    );
    const second = await replace({ seq, event: 2, offset: 5 });
    expect(await texts(second.writer!)).toEqual([question, 'shown', next]);
  });

  it('rejects a missing text span instead of returning partial history', async () => {
    const first = await begin();
    const seq = await append(first, start, text('gap', 1));
    const second = await replace({ seq, event: 1, offset: 2 });
    await expect(texts(second.writer!)).rejects.toThrow('Invalid Native text history');
  });

  it('does not infer display from generation and refuses a deleted session', async () => {
    const first = await begin();
    await append(first, start, text('hidden'), {
      type: 'generated',
      sessionClosed: false,
      teachingAgentFailedOrEmpty: false,
    });
    await expect(texts(first)).rejects.toThrow();
    const second = await replace(null);
    expect(await texts(second.writer!)).toEqual([question, next]);
    const [session] = await provider.runtimeStore.listSessions(scope.stageId, scope.learnerKey);
    await provider.runtimeStore.deleteSession(session.id);
    await expect(texts(second.writer!)).rejects.toThrow();
  });

  it('compacts a single large confirmed answer and restores only its displayed prefix', async () => {
    const first = await begin();
    const block = 'x'.repeat(30000);
    await append(first, start, text(block));
    for (let i = 1; i < 5; i++) await append(first, text(block, i * block.length));
    const seq = await append(first, text('visible-HIDDEN', block.length * 5));
    const second = await replace({ seq, event: 0, offset: 7 });
    const state = await inspect();
    const result = await history(second.writer!);
    expect(result.confirmedSummary).toMatchObject({ text: 'SEALED_SUMMARY', skip: 2 });
    expect(stream.mock.calls.length).toBeGreaterThan(1);
    const inputs = JSON.stringify(stream.mock.calls.map(([p]) => p.messages));
    expect(inputs).toContain('Speaker teacher');
    expect(inputs).toContain('visible');
    expect(inputs).not.toContain('HIDDEN');
    expect(inputs).not.toContain(next);
    const after = await inspect();
    expect(after.historySeq).toBeGreaterThan(second.writer!.acceptedSeq);
    expect({ ...after, historySeq: null }).toEqual(state);
    stream.mockClear();
    const third = await replace(null);
    expect(await texts(third.writer!)).toEqual([question, block.repeat(5) + 'visible', next, next]);
    expect(stream).not.toHaveBeenCalled();
  });

  it('leaves a failed summary interruptible and retries in the same conversation', async () => {
    const first = await begin();
    const block = 'y'.repeat(20000);
    await append(first, start, text(block));
    const seq = await append(first, text(block, block.length));
    const second = await replace({ seq, event: 0, offset: block.length });
    stream.mockImplementationOnce(() => {
      throw new Error('offline');
    });
    await expect(
      second.writer!.readHistory({ ...model, contextWindow: 64000 }, new AbortController().signal),
    ).rejects.toThrow();
    expect(await inspect()).toMatchObject({ status: 'interrupted', historySeq: null });
    const resumed = await control({ ...(await from('A')), type: 'continue' });
    expect((await history(resumed.writer!)).confirmedSummary?.text).toBe('SEALED_SUMMARY');
    expect(resumed.id).toBe(scope.instanceId);
  });

  it('restores two checkpoints and keeps the child window independent of the Director summary', async () => {
    let writer: Writer = await begin();
    for (let i = 0; i < 38; i++) {
      const visible = 'VISIBLE_' + i + '_END' + 'x'.repeat(2000);
      const seq = await append(writer, start, text(visible + 'UNPLAYED'));
      const replacement = await control({
        ...(await from('A')),
        type: 'replace',
        position: { seq, event: 1, offset: visible.length },
        question: 'QUESTION_' + i + '_END',
      });
      writer = replacement.writer!;
      await history(writer);
    }
    const input = await history(writer);
    expect(input.confirmedSummary?.text).toBe('SEALED_SUMMARY');
    expect(stream.mock.calls.length).toBeGreaterThanOrEqual(2);
    const prompts = JSON.stringify(stream.mock.calls.map(([p]) => p.messages));
    expect(prompts).toContain('VISIBLE_0_END');
    expect(prompts).toContain('SEALED_SUMMARY');
    expect(prompts).not.toContain('UNPLAYED');
    await runModels(writer, input);
    for (const source of ['pi-chat-director', 'pi-chat-native-child']) {
      const sent = stream.mock.calls.filter(([, name]) => name === source);
      expect(sent.length).toBeGreaterThan(0);
      for (const [params] of sent) {
        const body = JSON.stringify({ system: params.system, messages: params.messages });
        expect(body.includes('SEALED_SUMMARY')).toBe(source === 'pi-chat-director');
        expect(body).toContain('QUESTION_37_END');
        expect(body).toContain('VISIBLE_37_END');
        expect(body).not.toContain('UNPLAYED');
        expect(body).not.toContain('VISIBLE_0_END');
        if (source === 'pi-chat-native-child')
          expect(body.match(/VISIBLE_\d+_END/g)).toHaveLength(6);
      }
    }
  });
  async function runModels(
    writer: Writer,
    input: Awaited<ReturnType<typeof history>>,
    tools: string[] = [],
  ) {
    stream.mockClear();
    const teacher = { ...getBuiltInAgent('default-1')!, allowedActions: [] };
    const delegate = tools.length ? 3 : 1;
    let calls = 0;
    stream.mockImplementation((_params, source) => {
      const director = source === 'pi-chat-director';
      const read = director && calls === 0 && tools.length > 0;
      // A skipped delegation must leave the preceding read for the next child.
      const skip = director && calls === 1 && delegate === 3;
      const call = director && ++calls === delegate;
      const tool = director ? undefined : tools.shift();
      return {
        fullStream: (async function* () {
          if (director)
            yield {
              type: 'tool-call',
              toolCallId: randomUUID(),
              toolName: read ? 'read_scene' : call || skip ? 'call_agent' : 'cue_user',
              input: read
                ? { sceneId: 'PRIVATE_missing' }
                : call || skip
                  ? { agentId: skip ? 'absent' : teacher.id, instruction: 'Explain' }
                  : {},
            };
          else if (tool)
            yield {
              type: 'tool-call',
              toolCallId: tool,
              toolName: tool.startsWith('web') ? 'web_search' : 'fetch_url',
              input: tool.startsWith('web')
                ? { query: 'PRIVATE_query', maxResults: 3 }
                : { url: 'https://example.org/PRIVATE_page' },
            };
          else
            yield {
              type: 'text-delta',
              text: delegate === 3 ? 'Visible answer' : 'Next statement',
            };
          yield {
            type: 'finish',
            finishReason: director || tool ? 'tool-calls' : 'stop',
            totalUsage: { inputTokens: 0, outputTokens: 0 },
          };
        })(),
        usage: new Promise(() => {}),
      };
    });

    await executeNativeTurn(
      {
        ...model,
        ...input,
        nativeWebSearchConfig: { providerId: 'tavily', apiKey: 'PRIVATE_key' },
        nativeWebFetch: {
          mode: 'classroom',
          connection: {
            providerId: 'offline',
            managed: true,
            userEndpoint: false,
            origin: 'default',
          },
          workspaceId: null,
        },
        agents: [teacher],
        session: { sessionType: 'qa' },
        storeState: {
          stage: courseDocument(scope.stageId).stage,
          scenes: [],
          currentSceneId: null,
          mode: 'autonomous',
          whiteboardOpen: false,
        },
      },
      {
        acceptedSeq: writer.acceptedSeq,
        append: writer.append,
        stop: new AbortController().signal,
        timeoutMs: 10000,
      },
    );
  }

  async function logs() {
    const { rows } = await db.query(
      `SELECT r.seq,r.data->'payload'->'events' AS events FROM runtime_records r
       JOIN runtime_sessions s ON s.id=r.session_id WHERE s.stage_id=$1 ORDER BY r.seq`,
      [scope.stageId],
    );
    return rows.flatMap(({ seq, events }) =>
      ((events ?? []) as TurnEvent[]).map((e, event) => ({ e, seq: Number(seq), event })),
    );
  }

  it.each([true, false])(
    'replays settled tool pairs only for a fully displayed reply (full=%s)',
    async (full) => {
      const w = await begin();
      search
        .mockReset()
        .mockImplementationOnce(async () => {
          const committed = await logs();
          expect(
            committed.some(({ e }) => e.type === 'tool_start' && e.toolName === 'web_search'),
          ).toBe(true);
          return {
            query: 'PRIVATE_query',
            answer: 'PRIVATE_answer',
            sources: [
              {
                url: 'https://example.org/a',
                title: 'PRIVATE_title',
                content: 'PRIVATE_source' + 'x'.repeat(90000),
                score: 1,
              },
            ],
          };
        })
        .mockRejectedValueOnce(new Error('PRIVATE_diagnostic'));
      fetchPage.mockReset().mockResolvedValue({
        finalUrl: 'https://example.org/a',
        title: 'PRIVATE_title',
        markdown: 'PRIVATE_body' + 'z'.repeat(90000),
        truncated: false,
      });
      await runModels(w, await history(w), ['web-one', 'web-two', 'fetch']);
      expect(search).toHaveBeenCalledTimes(2);
      expect(fetchPage).toHaveBeenCalledOnce();
      const events = await logs();
      expect(JSON.stringify(events)).not.toContain('PRIVATE_');
      const { seq, event } = events.find(({ e }) => e.type === 'text')!;
      const r = await replace({ seq, event, offset: full ? 'Visible answer'.length : 7 });
      const h = await history(r.writer!);
      const check = (body: string) => {
        expect(body).toContain('Visible');
        expect(body).not.toContain('PRIVATE_');
        if (full) {
          expect(body.match(/read_scene → error/g)).toHaveLength(1);
          expect(body.match(/call_agent → ok/g)).toHaveLength(1);
          expect(body.match(/web_search → ok maxResults=3 sourceCount=1/g)).toHaveLength(1);
          expect(body.match(/web_search → error/g)).toHaveLength(1);
          expect(body).toContain('fetch_url → ok truncated=true');
        } else expect(body).not.toMatch(/Historical tools|sourceCount=|Visible answer/);
      };
      check(JSON.stringify(h));
      expect(h.messages[1].metadata?.agentId).toBe('default-1');
      await runModels(r.writer!, h);
      for (const name of ['pi-chat-director', 'pi-chat-native-child']) {
        const calls = stream.mock.calls.filter(([, source]) => source === name);
        expect(calls.length).toBeGreaterThan(0);
        for (const [params] of calls) {
          const body = JSON.stringify(params.messages);
          expect(body).toContain('Speaker');
          expect(body.match(/When[?]/g)).toHaveLength(1);
          check(body);
        }
      }
    },
  );

  it('replays a plain successful delegation without a tool note', async () => {
    const w = await begin();
    await runModels(w, await history(w));
    const { seq, event } = (await logs()).find(({ e }) => e.type === 'text')!;
    const r = await replace({ seq, event, offset: 'Next statement'.length });
    const h = await history(r.writer!);
    expect(h.messages[1]).toMatchObject({ role: 'assistant', metadata: { agentId: 'default-1' } });
    expect(h.messages[1].parts).toEqual([{ type: 'text', text: 'Next statement' }]);
    expect(JSON.stringify(h)).not.toMatch(/Historical tools|call_agent/);
    await runModels(r.writer!, h);
    for (const name of ['pi-chat-director', 'pi-chat-native-child']) {
      const calls = stream.mock.calls.filter(([, source]) => source === name);
      expect(calls.length).toBeGreaterThan(0);
      for (const [params] of calls) {
        const body = JSON.stringify(params.messages);
        expect(body).toContain('Speaker \\"default-1\\":');
        expect(body).toContain('Next statement');
        expect(body).not.toMatch(/Historical tools|call_agent →/);
      }
    }
  });

  it('rejects incomplete, ambiguous or unbound attempts even when the speech is intact', async () => {
    let w: Writer = await begin();
    search.mockReset().mockRejectedValue(new Error('PRIVATE_diagnostic'));
    await runModels(w, await history(w), ['web']);
    const original = (await logs()).map(({ e }) => e);
    const end = original.find((e) => e.type === 'tool_end' && e.toolCallId === 'web')!;
    if (end.type !== 'tool_end') throw new Error('missing tool result');
    const variants = [
      original.filter((e) => e !== end),
      original.concat(end),
      original.filter((e) => e.type !== 'tool_start' || e.toolName !== 'call_agent'),
      original.map((e) => (e === end ? { ...end, attemptSeq: end.attemptSeq + 1 } : e)),
      original.map((e) =>
        e === end ? { ...end, stepKey: { ...end.stepKey, stepSeq: end.stepKey.stepSeq + 1 } } : e,
      ),
      original.map((e) => (e === end ? { ...end, toolCallId: 'other' } : e)),
      original.map((e) =>
        e === end
          ? {
              stepKey: end.stepKey,
              attemptSeq: end.attemptSeq,
              toolCallId: end.toolCallId,
              type: 'tool_aborted' as const,
              toolName: 'web_search',
            }
          : e,
      ),
      original.map((e) =>
        e.type === 'agent_end' ? { ...e, data: { ...e.data, agentId: 'other' } } : e,
      ),
      original.map((e) =>
        e.type === 'run_end' && e.actor === 'child' ? { ...e, outcome: 'aborted' as const } : e,
      ),
    ];
    w = (await replace(null)).writer!;
    for (const variant of variants) {
      const seq = await append(w, ...variant);
      const event = variant.findIndex((e) => e.type === 'text');
      w = (await replace({ seq, event, offset: 'Visible answer'.length })).writer!;
      const h = JSON.stringify(await history(w));
      expect(h).toContain('Visible answer');
      expect(h).not.toMatch(/Historical tools|PRIVATE_/);
    }
  });

  it('does not settle an aborted duplicate ID with its earlier result', async () => {
    const w = await begin();
    search.mockReset().mockRejectedValue(new Error('PRIVATE_error'));
    await runModels(w, await history(w), ['web', 'web']);
    expect(search).toHaveBeenCalledOnce();
    const events = (await logs())
      .map(({ e }) => e)
      .filter((e) => 'toolCallId' in e && e.toolCallId === 'web');
    expect(events.map((e) => e.type)).toEqual([
      'tool_start',
      'tool_end',
      'tool_start',
      'tool_aborted',
    ]);
    expect((await inspect()).pendingTools).toHaveLength(1);
    const fresh = await replace(null);
    expect(JSON.stringify(await history(fresh.writer!))).not.toMatch(/Historical tools|PRIVATE_/);
    expect((await inspect()).pendingTools).toEqual([]);
  });

  it.each(['web', 'fetch'])(
    'waits for committed %s before external work and never retries an uncertain write',
    async (tool) => {
      const w = await begin();
      search.mockReset();
      fetchPage.mockReset();
      const uncertain: Writer['append'] = async (group, signal) => {
        const result = await w.append(group, signal);
        return group.events.some((e) => e.type === 'action') ? { status: 'unknown' } : result;
      };
      await expect(
        runModels({ ...w, append: uncertain }, await history(w), [tool]),
      ).rejects.toThrow('unknown');
      expect(search).not.toHaveBeenCalled();
      expect(fetchPage).not.toHaveBeenCalled();
      const account = { ...scope, learnerKey: 'user:alice' };
      await claimOwner(scope.learnerKey, account.learnerKey, { provider });
      scope = account;
      expect((await inspect()).pendingTools).toHaveLength(1);
      await expect(control({ ...(await from('A')), type: 'continue' })).rejects.toThrow();
      const r = await replace(null);
      expect(await texts(r.writer!)).toEqual([question, next]);
    },
  );

  it('keeps only the safe pair through compaction and checkpoint restoration', async () => {
    const w = await begin();
    search.mockReset().mockRejectedValue(new Error('PRIVATE_secret'));
    await runModels(w, await history(w), ['web']);
    const { seq, event } = (await logs()).find(({ e }) => e.type === 'text')!;
    const second = await replace({ seq, event, offset: 'Visible answer'.length });
    stream.mockReset().mockImplementation(() => summary('PAST_TOOLS'));
    const projected = await second.writer!.readHistory(
      { ...model, contextWindow: 256 },
      new AbortController().signal,
    );
    expect(projected.confirmedSummary?.text).toBe('PAST_TOOLS');
    const summaries = JSON.stringify(stream.mock.calls.map(([input]) => input.messages));
    expect(summaries).toContain('web_search');
    expect(summaries).not.toContain('PRIVATE_');
    const third = await replace(null);
    stream.mockClear();
    const restored = await history(third.writer!);
    expect(stream).not.toHaveBeenCalled();
    expect(JSON.stringify(restored)).toContain('web_search → error');
    expect(JSON.stringify(restored)).not.toContain('PRIVATE_');
    await runModels(third.writer!, restored);
    for (const [input, name] of stream.mock.calls) {
      const prompt = JSON.stringify(input.messages);
      expect(prompt).not.toContain('PRIVATE_');
      expect(prompt.includes('PAST_TOOLS')).toBe(name === 'pi-chat-director');
      expect(prompt.includes('web_search → error')).toBe(name === 'pi-chat-native-child');
    }
  });
  it('drops stale summary work if a learner stops during the model call', async () => {
    const first = await begin();
    const block = 'x'.repeat(18000);
    await append(first, start, text(block));
    const seq = await append(first, text(block, block.length));
    const second = await replace({ seq, event: 0, offset: block.length });
    const stop = { ...(await from('A')), type: 'stop' as const, position: null };
    stream.mockImplementationOnce(() => ({
      fullStream: (async function* () {
        await control(stop);
        yield* summary().fullStream;
      })(),
    }));
    await expect(history(second.writer!)).rejects.toThrow('Native turn unavailable');
    expect(await inspect()).toMatchObject({ status: 'stopped', historySeq: null });
  });

  it('restores by reference without reading the old heartbeat prefix again', async () => {
    const first = await begin();
    expect(await first.heartbeat()).toBe(true);
    const [session] = await provider.runtimeStore.listSessions(scope.stageId, scope.learnerKey);
    await db.query(
      `INSERT INTO runtime_records (id, session_id, seq, created_at, data)
       SELECT 'beat-' || n, session_id, n, created_at,
              data || jsonb_build_object('seq', n, 'id', 'beat-' || n)
       FROM runtime_records CROSS JOIN generate_series(2, 2048) n
       WHERE session_id = $1 AND seq = 1`,
      [session.id],
    );
    const second = await replace(null);
    expect(await texts(second.writer!)).toEqual([question, next]);
    const checkpoint = (await inspect()).historySeq;
    expect(checkpoint).toBeGreaterThan(second.writer!.acceptedSeq);
    const third = await replace(null);
    const reads = vi.spyOn(log, 'readNativeChatPage');
    try {
      expect(await texts(third.writer!)).toEqual([question, next, next]);
      const pages = reads.mock.calls.map(([, page]) => page.afterSeq);
      expect(pages.length).toBeGreaterThan(0);
      expect(pages.every((n) => n !== null && n >= 2048)).toBe(true);
    } finally {
      reads.mockRestore();
    }
    expect(stream).not.toHaveBeenCalled();
  });
  it.each([64, 2048])('sparse recent answer %i', async (n) => {
    const w = await begin();
    const block = 'x'.repeat(20000);
    await append(w, start, text(block));
    expect(await w.heartbeat()).toBe(true);
    const [session] = await provider.runtimeStore.listSessions(scope.stageId, scope.learnerKey);
    await db.query(
      `INSERT INTO runtime_records (id, session_id, seq, created_at, data)
       SELECT $3::text || i, session_id, i, created_at, data || jsonb_build_object('seq',i,'id',$3::text || i)
       FROM runtime_records CROSS JOIN generate_series(3,$2::int+2) i WHERE session_id=$1 AND seq=2`,
      [session.id, n, randomUUID()],
    );
    const seq = await append(w, text(block + 'UNPLAYED', block.length));
    const second = await replace({ seq, event: 0, offset: block.length });
    await history(second.writer!);
    const third = await replace(null);
    const reads = vi.spyOn(log, 'readNativeChatPage');
    try {
      expect(await texts(third.writer!)).toEqual([question, block + block, next, next]);
      const calls = reads.mock.calls.map(([, page]) => page);
      expect(calls.every((p) => p.throughSeq === 1 || (p.afterSeq ?? -1) >= n + 1)).toBe(true);
      expect(calls.length).toBeLessThanOrEqual(6);
    } finally {
      reads.mockRestore();
    }
  });
  it('advances checkpoints without summarizing tiny messages', async () => {
    let w: Writer = await begin();
    for (let i = 1; i <= 35; i++) {
      const seq = await append(w, start, text('ok'));
      const r = await replace({ seq, event: 1, offset: 2 });
      w = r.writer!;
      await history(w);
      expect(stream).not.toHaveBeenCalled();
    }
    expect((await inspect()).historySeq).not.toBeNull();
    expect(await texts(w)).toHaveLength(71);
  });

  async function sealLargeReply(writer: Writer, end: string) {
    const block = 'x'.repeat(18000);
    await append(writer, start, text(block));
    const seq = await append(writer, text(block + end + 'UNPLAYED', block.length));
    const turn = await replace({ seq, event: 0, offset: block.length + end.length });
    return turn.writer!;
  }

  it.each([1, 2])(
    'preserves the previous summary and uncovered text when batch %i is truncated',
    async (batch) => {
      const second = await sealLargeReply(await begin(), 'OLD_END');
      const prior = (await history(second)).confirmedSummary;
      expect(prior).toEqual({ text: 'SEALED_SUMMARY', skip: 2 });
      const checkpoint = (await inspect()).historySeq;
      const third = await sealLargeReply(second, 'NEW_END');
      stream.mockClear();
      if (batch === 2) stream.mockImplementationOnce(() => summary('PARTIAL_BATCH'));
      stream.mockImplementationOnce(() => summary('TRUNCATED', 'length'));

      const input = await history(third);
      expect(stream).toHaveBeenCalledTimes(batch);
      expect(input.confirmedSummary).toEqual(prior);
      expect(await inspect()).toMatchObject({ status: 'running', historySeq: checkpoint });
      await runModels(third, input);
      expect(stream.mock.calls.map(([, source]) => source)).toEqual(
        expect.arrayContaining(['pi-chat-director', 'pi-chat-native-child']),
      );
      for (const [params, source] of stream.mock.calls) {
        const body = JSON.stringify(params.messages);
        expect(body).toContain('NEW_END');
        expect(body.includes('SEALED_SUMMARY')).toBe(source === 'pi-chat-director');
        expect(body.includes('OLD_END')).toBe(source === 'pi-chat-native-child');
        expect(body).not.toMatch(/PARTIAL_BATCH|TRUNCATED|UNPLAYED/);
      }

      const fourth = await replace(null);
      stream.mockReset().mockImplementation(() => summary('RECOVERED'));
      expect((await history(fourth.writer!)).confirmedSummary?.text).toBe('RECOVERED');
      const retry = JSON.stringify(stream.mock.calls.map(([params]) => params.messages));
      expect(retry).toContain('NEW_END');
      expect(retry).toContain('SEALED_SUMMARY');
      expect(retry).not.toMatch(/OLD_END|PARTIAL_BATCH|TRUNCATED|UNPLAYED/);
    },
  );

  it('retries uncovered text even when a page checkpoint was saved after truncation', async () => {
    const first = await begin();
    for (let i = 0; i < 64; i++) await first.heartbeat();
    const second = await sealLargeReply(first, 'VISIBLE_END');
    stream.mockImplementationOnce(() => summary('TRUNCATED', 'length'));
    expect((await history(second)).confirmedSummary).toBeUndefined();
    expect((await inspect()).historySeq).toBeGreaterThan(second.acceptedSeq);

    stream.mockClear();
    const third = await replace(null);
    expect((await history(third.writer!)).confirmedSummary?.text).toBe('SEALED_SUMMARY');
    const retry = JSON.stringify(stream.mock.calls.map(([params]) => params.messages));
    expect(retry).toContain('VISIBLE_END');
    expect(retry).not.toMatch(/TRUNCATED|UNPLAYED/);
  });

  it('interrupts on a truncated summary and resumes with the same 64k window', async () => {
    const model64k = { ...model, contextWindow: 64000 };
    const second = await sealLargeReply(await begin(), 'VISIBLE_END');
    stream.mockImplementationOnce(() => summary('TRUNCATED', 'length'));
    await expect(second.readHistory(model64k, new AbortController().signal)).rejects.toThrow(
      /truncated/i,
    );
    expect(await inspect()).toMatchObject({ status: 'interrupted', historySeq: null });
    const resumed = await control({ ...(await from('A')), type: 'continue' });
    expect(resumed.id).toBe(scope.instanceId);
    const recovered = await resumed.writer!.readHistory(model64k, new AbortController().signal);
    expect(recovered.confirmedSummary?.text).toBe('SEALED_SUMMARY');
  });

  it('keeps confirmed raw history if a later summary batch fails within budget', async () => {
    const w = await begin();
    const block = 'a'.repeat(20000);
    await append(w, start, text(block));
    const seq = await append(w, text(block + 'UNPLAYED', block.length));
    const second = await replace({ seq, event: 0, offset: block.length });
    stream
      .mockImplementationOnce(() => summary('PARTIAL'))
      .mockImplementationOnce(() => {
        throw new Error('offline');
      });
    const input = await history(second.writer!);
    expect(stream).toHaveBeenCalledTimes(2);
    expect(input.confirmedSummary).toBeUndefined();
    expect(input.messages.map((m) => m.parts[0])).toEqual(
      [question, block + block, next].map((text) => ({ type: 'text', text })),
    );
    expect(await inspect()).toMatchObject({ status: 'running', historySeq: null });
    await runModels(second.writer!, input);
    for (const name of ['pi-chat-director', 'pi-chat-native-child']) {
      const sent = stream.mock.calls.filter(([, source]) => source === name);
      expect(sent.length).toBeGreaterThan(0);
      for (const [params] of sent) {
        const body = JSON.stringify({ system: params.system, messages: params.messages });
        expect(body.includes(block + block)).toBe(true);
        expect(body).not.toMatch(/UNPLAYED|PARTIAL/);
      }
    }
  });
  it('does not fall back to raw history when the summary is cancelled', async () => {
    const first = await begin();
    const block = 'a'.repeat(20000);
    await append(first, start, text(block));
    const seq = await append(first, text(block, block.length));
    const second = await replace({ seq, event: 0, offset: block.length });
    const controller = new AbortController();
    stream.mockImplementationOnce(() => {
      controller.abort(new Error('cancelled'));
      throw new Error('offline');
    });
    await expect(second.writer!.readHistory(model, controller.signal)).rejects.toThrow('cancelled');
    expect((await inspect()).historySeq).toBeNull();
  });

  it('resumes after two executions with seven then six displayed messages', async () => {
    let w: Writer = await begin(1500);
    for (const count of [7, 6]) {
      let seq = 0;
      for (let i = 0; i < count; i++) {
        const messageId = 'm' + i;
        seq = await append(
          w,
          { ...start, data: { ...start.data, messageId } },
          {
            type: 'text',
            text: 'x'.repeat(3000) + (i === count - 1 ? 'UNPLAYED' : ''),
            offset: 0,
            messageId,
          },
        );
      }
      await control({
        ...(await from('A')),
        type: 'progress',
        position: { seq, event: 1, offset: 3000 },
      });
      await new Promise((resolve) => setTimeout(resolve, 1600));
      expect((await inspect()).status).toBe('interrupted');
      const resumed = await control({ ...(await from('A')), type: 'continue' });
      w = resumed.writer!;
      const h = await history(w);
      expect(h.messages.filter((m) => m.role === 'user')).toHaveLength(1);
      expect(stream).not.toHaveBeenCalled();
    }
    const input = await history(w);
    expect(input.messages).toHaveLength(14);
    await runModels(w, input);
    for (const name of ['pi-chat-director', 'pi-chat-native-child']) {
      const calls = stream.mock.calls.filter(([, source]) => source === name);
      expect(calls.length).toBeGreaterThan(0);
      for (const [params] of calls) {
        const body = JSON.stringify({ system: params.system, messages: params.messages });
        expect(body).not.toContain('UNPLAYED');
        if (name === 'pi-chat-director') expect(body.match(/Why[?]/g)).toHaveLength(1);
        else expect(body.match(/x{3000}/g)).toHaveLength(12);
      }
    }
  });
});

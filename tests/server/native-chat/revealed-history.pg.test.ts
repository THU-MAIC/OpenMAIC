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
const stream = vi.hoisted(() => vi.fn());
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
function summary(text = 'SEALED_SUMMARY') {
  return {
    fullStream: (async function* () {
      yield { type: 'text-delta', text };
      yield {
        type: 'finish',
        finishReason: 'stop',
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

  async function begin() {
    const command = { ...scope, commandId: randomUUID(), question: 'Why?', controllerId: 'A' };
    const first = await acceptFirstTurn(provider, command);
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
    await expect(history(second.writer!)).rejects.toThrow();
    expect(await inspect()).toMatchObject({ status: 'interrupted', historySeq: null });
    const resumed = await control({ ...(await from('A')), type: 'continue' });
    expect((await history(resumed.writer!)).confirmedSummary?.text).toBe('SEALED_SUMMARY');
    expect(resumed.id).toBe(scope.instanceId);
  });

  it('restores two checkpoints and keeps the child window independent of the Director summary', async () => {
    let writer: Writer = await begin();
    for (let i = 0; i < 38; i++) {
      const visible = 'VISIBLE_' + i + '_END';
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
    stream.mockClear();
    const teacher = { ...getBuiltInAgent('default-1')!, allowedActions: [] };
    let calls = 0;
    stream.mockImplementation((_params, source) => {
      const director = source === 'pi-chat-director';
      const call = director && ++calls === 1;
      return {
        fullStream: (async function* () {
          if (director)
            yield {
              type: 'tool-call',
              toolCallId: randomUUID(),
              toolName: call ? 'call_agent' : 'cue_user',
              input: call ? { agentId: teacher.id, instruction: 'Explain' } : {},
            };
          else yield { type: 'text-delta', text: 'Visible answer' };
          yield {
            type: 'finish',
            finishReason: director ? 'tool-calls' : 'stop',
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
});

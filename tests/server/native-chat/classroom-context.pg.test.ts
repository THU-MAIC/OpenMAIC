import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { NATIVE_CHAT_PREFIX } from '@/lib/persistence/native-chat-log';
import {
  configurePersistenceHooks,
  resetPersistenceHooksForTests,
} from '@/lib/server/persistence-hooks/registry';
import { admitClassroomCommand } from '@/lib/server/native-chat/run-classroom';
import { startClassroomTurn, controlClassroomTurn } from '@/lib/server/native-chat/admission';
import { classroomState } from '@/lib/server/native-chat/classroom-context';

import { inspectTurn } from '@/lib/server/native-chat/turn-control';
import {
  interrupt,
  lockedTurn,
  Unavailable,
  type Provider,
} from '@/lib/server/native-chat/turn-log';
import type { Selection } from '@/lib/server/native-chat/turn-material';

import { courseDocument, storeFor } from '../../persistence/_stage-meta-tenancy-scenarios';

const stream = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai/llm', () => ({ streamLLM: stream }));

const url = process.env.PG_CONTRACT_URL;
const schema = 'classroom_context_' + randomUUID().replaceAll('-', '');
const author = 'user:author';
const principal = {
  ownerId: 'user:student',
  kind: 'user' as const,
  channel: 'web',
  roles: new Set<string>(),
  assurance: 'verified' as const,
};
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

const SECRETS = ['ZANSWER', 'ZANALYSIS', 'ZCOMMENT', 'Correct answer', 'Reference analysis'];
const ANSWERED = 'has NOT submitted';

function quizScene(stageId: string, id: string, order: number) {
  return {
    id: `${stageId}-${id}`,
    stageId,
    type: 'quiz' as const,
    title: 'Quiz ' + id,
    order,
    content: {
      type: 'quiz' as const,
      questions: [
        {
          id: 'q1',
          type: 'single' as const,
          question: `Stem ${id}?`,
          options: [
            { value: 'A', label: 'one' },
            { value: 'B', label: 'two' },
          ],
          answer: ['ZANSWER'],
          analysis: 'ZANALYSIS',
          hasAnswer: true,
          points: 1,
        },
        {
          id: 'q2',
          type: 'short_answer' as const,
          question: `Open ${id}?`,
          commentPrompt: 'ZCOMMENT',
        },
      ],
    },
  };
}

const discussion = (id: string, topic: string, agentId?: string) => ({
  id,
  type: 'discussion',
  topic,
  prompt: 'Ask for a counterexample.',
  ...(agentId ? { agentId } : {}),
});

function course(stageId: string, actions: unknown[]) {
  const doc = courseDocument(stageId) as ReturnType<typeof courseDocument> & {
    scenes: Array<Record<string, unknown>>;
  };
  Object.assign(doc.scenes[0], { actions });
  doc.scenes.push(quizScene(stageId, 'here', 1), quizScene(stageId, 'there', 2));
  return doc as never;
}

let prompts: { source: string; text: string }[] = [];
// Director: optional read_scene calls, one child, then hand back. Children speak once.
function script(...reads: string[]) {
  let step = 0;
  prompts = [];
  stream.mockImplementation((params: unknown, source: string) => {
    prompts.push({ source, text: JSON.stringify(params) ?? '' });
    const director = source === 'pi-chat-director';
    const plan = [
      ...reads.map((sceneId) => ({ toolName: 'read_scene', input: { sceneId } })),
      { toolName: 'call_agent', input: { agentId: 'default-1', instruction: 'Go' } },
      { toolName: 'cue_user', input: { prompt: 'Your turn?' } },
    ];
    const call = director ? plan[Math.min(step++, plan.length - 1)] : undefined;
    return {
      fullStream: (async function* () {
        if (call) yield { type: 'tool-call', toolCallId: randomUUID(), ...call };
        else yield { type: 'text-delta', text: 'Hello learners' };
        yield {
          type: 'finish',
          finishReason: call ? 'tool-calls' : 'stop',
          totalUsage: { inputTokens: 0, outputTokens: 0 },
        };
      })(),
      usage: new Promise(() => {}),
    };
  });
}
const sent = (director: boolean) =>
  prompts
    .filter((p) => (p.source === 'pi-chat-director') === director)
    .map((p) => p.text)
    .join('\n');

describe.skipIf(!url)('Native classroom context', () => {
  let admin: Pool, db: Pool, provider: Provider, stageId: string, selection: Selection;
  const start = (question: string, sel: Selection = selection, commandId = randomUUID()) =>
    startClassroomTurn(provider, principal, {
      stageId,
      commandId,
      controllerId: 'page',
      question,
      selection: sel,
    });
  const host = (command: Parameters<typeof admitClassroomCommand>[2]) =>
    admitClassroomCommand(provider, principal, command, {
      shutdown: new AbortController().signal,
      workspaceId: null,
      timeoutMs: 15000,
    });
  const launch = (question: string, sel: Selection, commandId = randomUUID()) =>
    host({ start: { stageId, commandId, controllerId: 'page', question, selection: sel } });
  const opening = () => ({ ...selection, discussionActionId: 'd1' });
  const scope = (instanceId: string) => ({ stageId, learnerKey: principal.ownerId, instanceId });
  const records = async (instanceId: string) =>
    (
      await db.query<{ seq: number; payload: Record<string, unknown> }>(
        "SELECT seq::int, data->'payload' AS payload FROM runtime_records WHERE session_id=$1 ORDER BY seq",
        [NATIVE_CHAT_PREFIX + instanceId],
      )
    ).rows;
  const halt = (instanceId: string) =>
    provider.withTransaction(async (tx) => interrupt(tx, await lockedTurn(tx, scope(instanceId))));

  beforeAll(async () => {
    vi.stubEnv('ASSET_S3_BUCKET', '');
    configurePersistenceHooks({
      name: 'test',
      library: { name: 'listed', list: async () => [stageId] },
    });
    admin = new Pool({ connectionString: url });
    await admin.query('CREATE SCHEMA ' + schema);
    db = new Pool({ connectionString: url, options: '-c search_path=' + schema });
    provider = await getServerPersistenceProvider(schema, () => db);
  });
  afterAll(async () => {
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
    resetPersistenceHooksForTests();
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    stageId = randomUUID();
    selection = { sceneId: stageId + '-scene', agents: [{ source: 'builtin', id: 'default-1' }] };
    await storeFor(db, author).saveDocument(
      course(stageId, [discussion('d1', 'ZTOPIC', 'default-1')]),
    );
  });

  it('opens a discussion from the current course without a learner message', async () => {
    const commandId = randomUUID();
    const { receipt: a, run } = await launch('', opening(), commandId);
    script();
    await run!();
    expect(sent(true)).toContain('ZTOPIC');
    expect(sent(true)).toContain('Ask for a counterexample.');
    expect(sent(true)).toContain(String.raw`initiator (\"default-1\")`);
    expect(sent(true)).not.toContain('<latest_user_message>');
    const log = await records(a.id);
    expect(log[0].payload).toMatchObject({ question: '', selection: { discussionActionId: 'd1' } });
    expect(log.at(-1)!.payload.events).toContainEqual(
      expect.objectContaining({ type: 'generated' }),
    );

    const again = await start('', opening(), commandId);
    expect(again).toMatchObject({ id: a.id, duplicate: true, material: undefined });
    await expect(
      start('', { ...opening(), discussionActionId: 'd2' }, commandId),
    ).rejects.toThrow();
  });

  it('rejects invalid openings before commit and leaves the previous turn intact', async () => {
    const a = await start('Why?');
    if (!a.material) throw Error('expected a new execution');
    expect(a.material.session).toEqual({ sessionType: 'qa' });
    const before = await inspectTurn(provider, scope(a.id));
    const authored = async (actions: unknown[]) => {
      await storeFor(db, author).saveDocument(course(stageId, actions));
      await expect(start('', opening())).rejects.toThrow(Unavailable);
    };
    await authored([]);
    await authored([discussion('d1', 'X'), discussion('d1', 'Y')]);
    await authored([{ id: 'd1', type: 'speech', text: 'Hi' }]);
    await authored([discussion('d1', 'X', 'default-2')]);
    await authored([discussion('d1', '  ')]);
    await storeFor(db, author).saveDocument(course(stageId, [discussion('d1', 'X')]));
    await expect(start('Hi', opening())).rejects.toThrow('Invalid Native first turn');
    await expect(start('', selection)).rejects.toThrow('Invalid Native first turn');
    const replace = {
      type: 'replace' as const,
      commandId: randomUUID(),
      controllerId: 'page',
      turnSeq: 0,
      controlSeq: 0,
      position: null,
      question: 'Next?',
      selection: opening(),
    };
    await expect(controlClassroomTurn(provider, principal, a.id, replace)).rejects.toThrow(
      Unavailable,
    );
    expect(await inspectTurn(provider, scope(a.id))).toEqual(before);
    expect((await start('', opening())).material?.session.triggerAgentId).toBeUndefined();
  });

  it('interrupts a discussion mid-sentence and continues against the edited course', async () => {
    const { receipt: a, run } = await launch('', opening());
    script();
    await run!();
    const log = await records(a.id);
    const events = (r: (typeof log)[number]) => (r.payload.events ?? []) as { type: string }[];
    const output = log.find((r) => events(r).some((e) => e.type === 'text'))!;
    const event = events(output).findIndex((e) => e.type === 'text');

    // Half a sentence was shown, then the learner interjected.
    const b = await host({
      instanceId: a.id,
      control: {
        type: 'replace',
        commandId: randomUUID(),
        controllerId: 'page',
        turnSeq: 0,
        controlSeq: 0,
        position: { seq: output.seq, event, offset: 5 },
        question: 'Wait?',
        selection,
      },
    });
    script();
    await b.run!();
    for (const director of [true, false]) {
      const first = prompts.find((p) => (p.source === 'pi-chat-director') === director)!.text;
      expect(first).toContain('Hello');
      expect(first).toContain('Wait?');
      expect(first).not.toContain('Hello learners');
      expect(first).not.toContain('ZTOPIC');
    }

    // A fresh discussion is interrupted, edited, deleted and restored.
    const c = await start('', opening());
    if (!c.material) throw Error('expected a new execution');
    await halt(c.id);
    const state = await inspectTurn(provider, scope(c.id));
    const resume = {
      type: 'continue' as const,
      commandId: randomUUID(),
      controllerId: 'page',
      turnSeq: state.turnSeq,
      controlSeq: state.controlSeq,
    };
    await storeFor(db, author).saveDocument(course(stageId, []));
    await expect(controlClassroomTurn(provider, principal, c.id, resume)).rejects.toThrow(
      Unavailable,
    );
    expect(await inspectTurn(provider, scope(c.id))).toEqual(state);
    await storeFor(db, author).saveDocument(course(stageId, [discussion('d1', 'ZEDITED')]));
    const d = await host({ instanceId: c.id, control: resume });
    script();
    await d.run!();
    expect(sent(true)).toContain('ZEDITED');
    expect(sent(true)).not.toContain('ZTOPIC');
  });

  it('finishes a slide turn despite malformed questions and options on another page', async () => {
    const doc = courseDocument(stageId);
    const quiz = quizScene(stageId, 'other', 1);
    const [choice, open] = quiz.content.questions;
    // Stored quizzes only require an array at the questions boundary.
    Object.assign(quiz.content, {
      questions: [
        null,
        { ...open, options: {} },
        {
          ...choice,
          options: [null, { value: 'X', label: { analysis: 'ZANALYSIS' } }, ...choice.options!],
        },
      ],
    });
    await storeFor(db, author).saveDocument({ ...doc, scenes: [...doc.scenes, quiz] });
    script(quiz.id);
    const { receipt, run } = await launch('Explain this slide.', selection);
    await run!();
    expect((await inspectTurn(provider, scope(receipt.id))).status).toBe('generated');
    for (const prompt of [sent(true), sent(false)]) {
      expect(prompt).toContain('Open other?');
      expect(prompt).toContain('Stem other?');
      expect(prompt).toContain('A. one | B. two');
      expect(prompt).toContain('whether the student has submitted is unknown');
      for (const marker of [...SECRETS, ANSWERED, 'X. ']) expect(prompt).not.toContain(marker);
    }
  });

  it('gives quiz stems and options only, without claiming a submission state', async () => {
    selection = { ...selection, sceneId: stageId + '-here' };
    const a = await start('Help with the quiz?');
    if (!a.material) throw Error('expected a new execution');
    script(stageId + '-here', stageId + '-there');
    const { run } = await launch('Help with the quiz?', selection);
    await run!();
    const director = sent(true);
    const child = sent(false);
    // Quiz text reaches prompts only as read_scene evidence, for this page and another.
    for (const stem of ['Stem here?', 'Stem there?', 'Open there?'])
      expect(director).toContain(stem);
    expect(child).toContain('Stem there?');
    for (const text of [director, child]) {
      expect(text).toContain('A. one');
      expect(text).toContain('whether the student has submitted is unknown');
      expect(text).toContain('Do NOT reveal the correct answer');
    }
    for (const marker of [...SECRETS, ANSWERED]) expect(director + child).not.toContain(marker);
    // The document itself, and so the client and the legacy path, are unchanged.
    const quiz = a.material.document.scenes[1].content as { questions: { analysis?: string }[] };
    expect(quiz.questions[0].analysis).toBe('ZANALYSIS');
    const forged = JSON.parse(JSON.stringify(classroomState(a.material)));
    expect(Object.getOwnPropertySymbols(forged)).toEqual([]);
  });
});

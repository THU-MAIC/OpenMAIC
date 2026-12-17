/**
 * planResume: the five transcript tail states a crash can leave behind.
 *
 * These are pure-function tests of the resume planner — the state machine that
 * decides whether a reclaimed session starts fresh, continues, repairs dangling
 * tool calls, or is already done. The PG-backed claim path that feeds it is
 * covered by session-store.pg.test.ts.
 */
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { describe, expect, it } from 'vitest';

import { planResume } from '@/lib/server/agent-runtime/resume';

const user = (text: string) => ({ role: 'user', content: text }) as unknown as AgentMessage;

const assistantText = (text: string) =>
  ({
    role: 'assistant',
    content: [{ type: 'text', text }],
  }) as unknown as AgentMessage;

const interruptedAssistant = (
  content: unknown[],
  marker: { stopReason?: string; errorMessage?: string } = { stopReason: 'aborted' },
) =>
  ({
    role: 'assistant',
    content,
    ...marker,
  }) as unknown as AgentMessage;

const assistantWithCalls = (calls: { id: string; name: string }[]) =>
  ({
    role: 'assistant',
    content: calls.map((c) => ({ type: 'toolCall', id: c.id, name: c.name, arguments: {} })),
  }) as unknown as AgentMessage;

const toolResult = (toolCallId: string, toolName = 'generate_scene') =>
  ({
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text: 'ok' }],
    isError: false,
  }) as unknown as AgentMessage;

const failingToolResult = (toolCallId: string, toolName = 'ask_user') =>
  ({
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text: 'nope' }],
    isError: true,
  }) as unknown as AgentMessage;

describe('planResume', () => {
  it('starts fresh on an empty or missing transcript', () => {
    expect(planResume(null)).toEqual({ kind: 'start' });
    expect(planResume([])).toEqual({ kind: 'start' });
  });

  it('continues when the tail is the user prompt (no assistant turn completed)', () => {
    const transcript = [user('build a course')];
    const plan = planResume(transcript);
    expect(plan.kind).toBe('continue');
    if (plan.kind === 'continue') {
      expect(plan.messages).toHaveLength(1);
      expect(plan.repairedToolCalls).toEqual([]);
    }
  });

  it('continues when the tail is a tool result (tool committed, next turn never ran)', () => {
    const transcript = [
      user('build a course'),
      assistantWithCalls([{ id: 'c1', name: 'generate_outline' }]),
      toolResult('c1', 'generate_outline'),
    ];
    const plan = planResume(transcript);
    expect(plan.kind).toBe('continue');
    if (plan.kind === 'continue') {
      expect(plan.messages).toHaveLength(3);
      expect(plan.repairedToolCalls).toEqual([]);
    }
  });

  it('settles already-complete when the tail is a SUCCESSFUL ask_user result (crash before finishSession)', () => {
    // The worker died after the ask_user checkpoint but before finishSession:
    // the runner's afterToolCall had already stopped the loop on the question,
    // so a takeover must NOT `continue()` the agent — it would answer its own
    // question and cross the consent gate.
    const transcript = [
      user('plan my week'),
      assistantWithCalls([{ id: 'c1', name: 'ask_user' }]),
      toolResult('c1', 'ask_user'),
    ];
    expect(planResume(transcript)).toEqual({ kind: 'already-complete', messages: transcript });
  });

  it.each(['request_skill_review', 'complete_stage'])(
    'continues past a successful %s: no teaching tool settles a run',
    (name) => {
      // Transcripts recorded under the earlier teaching protocol end with these tools.
      // A takeover reads their results like those of any other tool.
      const prefix = [
        user('Teach me'),
        assistantWithCalls([
          { id: 'read', name: 'read_next_skill' },
          { id: 'review', name },
          { id: 'tail', name: 'read_file' },
        ]),
        toolResult('read', 'read_next_skill'),
      ];
      const transcript = [...prefix, toolResult('review', name), toolResult('tail', 'read_file')];
      const continued = { kind: 'continue', messages: transcript, repairedToolCalls: [] };
      expect(planResume(transcript)).toEqual(continued);
      expect(planResume([...transcript, interruptedAssistant([])])).toEqual(continued);
      expect(planResume([...prefix, toolResult('review', name)]).kind).toBe('continue');
      expect(planResume([...prefix, failingToolResult('review', name)]).kind).toBe('continue');
      expect(planResume([...transcript, user('I checked the example')]).kind).toBe('continue');
    },
  );

  it('settles a teaching turn on its reply, and continues one that stopped at a content tool', () => {
    const worked = [
      user('Write the plan'),
      assistantWithCalls([{ id: 'write', name: 'write_file' }]),
      toolResult('write', 'write_file'),
    ];
    // The file was saved but nothing was said yet: the turn still owes its reply.
    expect(planResume(worked)).toEqual({
      kind: 'continue',
      messages: worked,
      repairedToolCalls: [],
    });
    const replied = [
      ...worked,
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'The plan is in PLAN.md.' }],
        stopReason: 'stop',
      } as unknown as AgentMessage,
    ];
    expect(planResume(replied)).toEqual({ kind: 'already-complete', messages: replied });
  });

  it('settles after a durable successful create_skill instead of creating it twice on takeover', () => {
    const transcript = [
      user('Save this method as a skill'),
      assistantWithCalls([{ id: 'c1', name: 'create_skill' }]),
      toolResult('c1', 'create_skill'),
    ];
    expect(planResume(transcript)).toEqual({ kind: 'already-complete', messages: transcript });
  });

  it('settles already-complete when ask_user shares a trailing batch with another tool (its result may not be last)', () => {
    // a mixed trailing batch residue: ask_user + another tool in one batch. The other result can
    // land AFTER ask_user's in the checkpointed transcript; the trailing
    // successful ask_user must still be recognized as the run's terminal state.
    const transcript = [
      user('plan my week'),
      assistantWithCalls([
        { id: 'c1', name: 'ask_user' },
        { id: 'c2', name: 'list_scenes' },
      ]),
      toolResult('c1', 'ask_user'),
      toolResult('c2', 'list_scenes'),
    ];
    expect(planResume(transcript)).toEqual({ kind: 'already-complete', messages: transcript });
  });

  it('still continues when the trailing ask_user result is an ERROR (the agent recovers)', () => {
    const transcript = [
      user('plan my week'),
      assistantWithCalls([{ id: 'c1', name: 'ask_user' }]),
      failingToolResult('c1', 'ask_user'),
    ];
    const plan = planResume(transcript);
    expect(plan.kind).toBe('continue');
    if (plan.kind === 'continue') expect(plan.repairedToolCalls).toEqual([]);
  });

  it.each(['ask_user', 'create_skill'])(
    'settles on a successful %s even when a sibling call failed or has no result yet',
    (name) => {
      // One successful ask_user / create_skill in the trailing batch is terminal on its own.
      const calls = assistantWithCalls([
        { id: 'c1', name: 'list_scenes' },
        { id: 'c2', name },
        { id: 'c3', name: 'read_stage' },
      ]);
      const failedSibling = [
        user('plan my week'),
        calls,
        failingToolResult('c1', 'list_scenes'),
        toolResult('c2', name),
        failingToolResult('c3', 'read_stage'),
      ];
      expect(planResume(failedSibling)).toEqual({
        kind: 'already-complete',
        messages: failedSibling,
      });
      const unansweredSibling = [
        user('plan my week'),
        calls,
        toolResult('c1', 'list_scenes'),
        toolResult('c2', name),
      ];
      expect(planResume(unansweredSibling)).toEqual({
        kind: 'already-complete',
        messages: unansweredSibling,
      });
    },
  );

  describe('offered replies (cue_user)', () => {
    const prompt = user('Teach me about parameters');
    const continued = (messages: AgentMessage[]) => ({
      kind: 'continue',
      messages,
      repairedToolCalls: [],
    });

    it('settles already-complete on a trailing successful cue_user', () => {
      const transcript = [
        prompt,
        assistantWithCalls([{ id: 'cue', name: 'cue_user' }]),
        toolResult('cue', 'cue_user'),
      ];
      expect(planResume(transcript)).toEqual({ kind: 'already-complete', messages: transcript });
      // An empty frame left while unwinding does not reopen the turn.
      expect(planResume([...transcript, interruptedAssistant([])])).toEqual({
        kind: 'already-complete',
        messages: transcript,
      });
    });

    it.each([
      ['cue_user first', ['cue', 'write']],
      ['cue_user last', ['write', 'cue']],
    ] as const)(
      'settles already-complete when cue_user and a sibling call both succeeded (%s)',
      (_label, order) => {
        const names = { cue: 'cue_user', write: 'write_file' };
        const transcript = [
          prompt,
          assistantWithCalls(order.map((id) => ({ id, name: names[id] }))),
          ...order.map((id) => toolResult(id, names[id])),
        ];
        expect(planResume(transcript)).toEqual({ kind: 'already-complete', messages: transcript });
        // The order the results were saved in does not matter either.
        const reversed = [
          ...transcript.slice(0, 2),
          ...[...order].reverse().map((id) => toolResult(id, names[id])),
        ];
        expect(planResume(reversed)).toEqual({ kind: 'already-complete', messages: reversed });
      },
    );

    it.each([
      ['before', ['write', 'cue']],
      ['after', ['cue', 'write']],
    ] as const)(
      'continues when a sibling call failed %s the successful cue_user',
      (_label, order) => {
        // The live loop does not end a batch with a failed call: the tutor still has to recover.
        const transcript = [
          prompt,
          assistantWithCalls([
            { id: 'write', name: 'write_file' },
            { id: 'cue', name: 'cue_user' },
          ]),
          ...order.map((id) =>
            id === 'cue' ? toolResult('cue', 'cue_user') : failingToolResult('write', 'write_file'),
          ),
        ];
        expect(planResume(transcript)).toEqual(continued(transcript));
      },
    );

    it('continues when the cue_user result is an error, alone or beside a successful sibling', () => {
      const alone = [
        prompt,
        assistantWithCalls([{ id: 'cue', name: 'cue_user' }]),
        failingToolResult('cue', 'cue_user'),
      ];
      expect(planResume(alone)).toEqual(continued(alone));
      const besideSuccess = [
        prompt,
        assistantWithCalls([
          { id: 'write', name: 'write_file' },
          { id: 'cue', name: 'cue_user' },
        ]),
        toolResult('write', 'write_file'),
        failingToolResult('cue', 'cue_user'),
      ];
      expect(planResume(besideSuccess)).toEqual(continued(besideSuccess));
    });

    it.each([
      ['issued before cue_user', ['write', 'cue']],
      ['issued after cue_user', ['cue', 'write']],
    ] as const)(
      'continues when a sibling call of the same frame has no result yet (%s)',
      (_label, order) => {
        // The worker stopped while the sibling was still running: the batch is not finished.
        const names = { cue: 'cue_user', write: 'write_file' };
        const transcript = [
          prompt,
          assistantWithCalls(order.map((id) => ({ id, name: names[id] }))),
          toolResult('cue', 'cue_user'),
        ];
        expect(planResume(transcript)).toEqual(continued(transcript));
      },
    );

    it('continues when the successful cue_user belongs to an earlier, answered turn', () => {
      const transcript = [
        prompt,
        assistantWithCalls([{ id: 'cue', name: 'cue_user' }]),
        toolResult('cue', 'cue_user'),
        user('The second one'),
        assistantWithCalls([{ id: 'read', name: 'read_file' }]),
        toolResult('read', 'read_file'),
      ];
      expect(planResume(transcript)).toEqual(continued(transcript));
      // The learner's answer itself is a new input, not a finished turn.
      expect(planResume(transcript.slice(0, 4))).toEqual(continued(transcript.slice(0, 4)));
    });
  });

  it('continues when a successful ask_user is in the MIDDLE of the transcript (already answered, work followed)', () => {
    // ask_user at turn 1 was answered; the answer's run did real work after.
    // Only the TRAILING tool-result run is scanned, so this stays a normal
    // continuation point rather than a false already-complete.
    const transcript = [
      user('plan my week'),
      assistantWithCalls([{ id: 'c1', name: 'ask_user' }]),
      toolResult('c1', 'ask_user'),
      user('option B'),
      assistantWithCalls([{ id: 'c2', name: 'generate_outline' }]),
      toolResult('c2', 'generate_outline'),
    ];
    const plan = planResume(transcript);
    expect(plan.kind).toBe('continue');
    if (plan.kind === 'continue') expect(plan.repairedToolCalls).toEqual([]);
  });

  it('reports dangling tool calls without mutating the durable recovery view', () => {
    const transcript = [
      user('build a course'),
      assistantWithCalls([
        { id: 'c1', name: 'generate_scene' },
        { id: 'c2', name: 'generate_scene' },
      ]),
      // c1 committed before the crash; c2 dangled.
      toolResult('c1'),
      assistantText('page 1 done'),
      assistantWithCalls([{ id: 'c3', name: 'generate_scene' }]),
    ];
    const plan = planResume(transcript);
    expect(plan.kind).toBe('continue');
    if (plan.kind !== 'continue') throw new Error('unreachable');
    expect(plan.repairedToolCalls).toEqual(['c3']);
    expect(plan.messages).toEqual(transcript);
  });

  it('reports already-complete when the tail assistant message has no tool calls', () => {
    const transcript = [user('build a course'), assistantText('all done, enjoy the course')];
    const plan = planResume(transcript);
    expect(plan.kind).toBe('already-complete');
  });

  it('continues after abort during non-empty thinking instead of settling a partial turn', () => {
    const transcript = [
      user('build a course'),
      interruptedAssistant([{ type: 'thinking', thinking: 'I should first inspect the outline' }]),
    ];
    expect(planResume(transcript)).toEqual({
      kind: 'continue',
      messages: [transcript[0]],
      repairedToolCalls: [],
    });
  });

  it('continues after abort during partial text instead of settling a partial answer', () => {
    const transcript = [
      user('build a course'),
      interruptedAssistant([{ type: 'text', text: 'I have created the first' }]),
    ];
    expect(planResume(transcript)).toEqual({
      kind: 'continue',
      messages: [transcript[0]],
      repairedToolCalls: [],
    });
  });

  it.each([
    ['error stop reason', { stopReason: 'error' }],
    ['length stop reason', { stopReason: 'length' }],
    ['non-empty errorMessage', { errorMessage: 'provider disconnected' }],
  ] as const)('strips a partial assistant frame marked by %s', (_label, marker) => {
    const transcript = [
      user('build'),
      interruptedAssistant([{ type: 'text', text: 'partial' }], marker),
    ];
    expect(planResume(transcript)).toMatchObject({ kind: 'continue', messages: [transcript[0]] });
  });

  it('continues from a durable tool result when abort happens during the next tool turn', () => {
    const transcript = [
      user('build a course'),
      assistantWithCalls([{ id: 'c1', name: 'generate_scene' }]),
      toolResult('c1'),
      interruptedAssistant([], { stopReason: 'aborted' }),
    ];
    expect(planResume(transcript)).toEqual({
      kind: 'continue',
      messages: transcript.slice(0, -1),
      repairedToolCalls: [],
    });
  });

  it('keeps a clean stop frame terminal even if its content is empty', () => {
    const completed = interruptedAssistant([], { stopReason: 'stop' });
    const transcript = [user('nothing more to add'), completed];
    expect(planResume(transcript)).toEqual({ kind: 'already-complete', messages: transcript });
  });

  it('treats unknown future content blocks as non-empty', () => {
    const futureOutput = interruptedAssistant([{ type: 'audio', data: 'durable-output' }], {
      stopReason: 'stop',
    });
    const transcript = [user('make audio'), futureOutput];
    expect(planResume(transcript)).toEqual({ kind: 'already-complete', messages: transcript });
  });

  it.each([
    ['missing text', { type: 'text' }],
    ['non-string text', { type: 'text', text: 42 }],
    ['missing thinking', { type: 'thinking' }],
    ['non-string thinking', { type: 'thinking', thinking: { partial: true } }],
  ])('conservatively preserves a malformed known block: %s', (_label, block) => {
    const malformed = interruptedAssistant([block], { stopReason: 'toolUse' });
    const transcript = [user('keep evidence'), malformed];
    expect(planResume(transcript)).toEqual({ kind: 'already-complete', messages: transcript });
  });

  it('removes consecutive empty assistant tail frames before resuming', () => {
    const empty = { role: 'assistant', content: [] } as unknown as AgentMessage;
    const whitespaceOnly = {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '  \n ' },
        { type: 'text', text: '\t' },
      ],
    } as unknown as AgentMessage;
    const transcript = [user('build a course'), empty, whitespaceOnly];
    expect(planResume(transcript)).toEqual({
      kind: 'continue',
      messages: [transcript[0]],
      repairedToolCalls: [],
    });
  });

  it('starts fresh when stripping empty assistant frames empties the transcript', () => {
    const malformed = { role: 'assistant' } as unknown as AgentMessage;
    expect(planResume([malformed])).toEqual({ kind: 'start' });
  });

  it('repairs dangling calls exposed by stripping an empty assistant tail', () => {
    const transcript = [
      user('build a course'),
      assistantWithCalls([{ id: 'c1', name: 'generate_scene' }]),
      { role: 'assistant', content: [] } as unknown as AgentMessage,
    ];
    const plan = planResume(transcript);
    expect(plan.kind).toBe('continue');
    if (plan.kind !== 'continue') throw new Error('unreachable');
    expect(plan.repairedToolCalls).toEqual(['c1']);
    expect(plan.messages).not.toContain(transcript[2]);
    expect(plan.messages).toEqual(transcript.slice(0, -1));
  });

  it('preserves a successful terminal side effect exposed by stripping an empty tail', () => {
    const transcript = [
      user('plan my week'),
      assistantWithCalls([{ id: 'c1', name: 'ask_user' }]),
      toolResult('c1', 'ask_user'),
      { role: 'assistant', content: [] } as unknown as AgentMessage,
    ];
    expect(planResume(transcript)).toEqual({
      kind: 'already-complete',
      messages: transcript.slice(0, -1),
    });
  });

  it('treats fully-answered trailing calls as a normal continuation point', () => {
    const transcript = [
      user('build a course'),
      // Results precede the assistant message (re-ordered before checkpoint).
      toolResult('c1'),
      assistantWithCalls([{ id: 'c1', name: 'list_scenes' }]),
    ];
    const plan = planResume(transcript);
    expect(plan.kind).toBe('continue');
    if (plan.kind === 'continue') expect(plan.repairedToolCalls).toEqual([]);
  });

  it('falls back to the longest legal prefix on an unknown trailing role', () => {
    const weird = { role: 'custom', content: [] } as unknown as AgentMessage;
    const transcript = [user('a'), assistantText('b'), toolResult('c1'), weird];
    const plan = planResume(transcript);
    expect(plan.kind).toBe('continue');
    if (plan.kind === 'continue') {
      expect(plan.messages).toHaveLength(3);
      expect(plan.messages[plan.messages.length - 1].role).toBe('toolResult');
    }
  });
});

it('waits for the retry answer even after a blocked sibling tool result', () => {
  const transcript = [
    user('edit'),
    assistantWithCalls([
      { id: '1', name: 'edit_deck' },
      { id: '2', name: 'generate_scene' },
    ]),
    { ...failingToolResult('1', 'edit_deck'), details: { retryQuestionPending: true } },
    failingToolResult('2', 'generate_scene'),
  ];
  expect(planResume(transcript).kind).toBe('already-complete');
  expect(planResume([...transcript, user('stop')]).kind).toBe('continue');
});

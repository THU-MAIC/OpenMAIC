import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBuiltInAgent } from '@/lib/orchestration/registry/built-in';
import {
  executeNativeTurn,
  type PreparedTurn,
  type OutputGroup,
  type TurnExecution,
} from '@/lib/server/native-chat/execute-turn';

const stream = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai/llm', () => ({ streamLLM: stream }));

const teacher = { ...getBuiltInAgent('default-1')!, allowedActions: [] };
const assistant = { ...teacher, id: 'peer', name: 'Peer', role: 'assistant' as const };

function prepare(sessionType: 'qa' | 'discussion' = 'qa'): PreparedTurn {
  return {
    agents: [teacher, assistant],
    session: { sessionType },
    messages: [{ id: 'question', role: 'user', parts: [{ type: 'text', text: 'Why?' }] }],
    storeState: {
      stage: { id: 'lesson', name: 'Lesson', createdAt: 1, updatedAt: 1 },
      scenes: [],
      outlines: [],
      currentSceneId: null,
      mode: 'autonomous',
      whiteboardOpen: false,
    },
    languageModel: { provider: 'test.provider', modelId: 'offline' } as never,
    thinkingConfig: { mode: 'disabled', enabled: false },
  };
}

// Drive the real Pi loop at the provider boundary, including nested child runs.
function script(replies: string[][], afterText?: () => Promise<void>) {
  let turn = 0;
  stream.mockImplementation((_params, source) => {
    const director = source === 'pi-chat-director';
    const index = director ? turn++ : turn - 1;
    const agent = [teacher, assistant][index];
    return {
      fullStream: (async function* () {
        if (director) {
          yield {
            type: 'tool-call',
            toolCallId: 'reused-id',
            toolName: index < replies.length ? 'call_agent' : 'cue_user',
            input: index < replies.length ? { agentId: agent.id, instruction: 'Explain' } : {},
          };
        } else {
          for (const text of replies[index]) yield { type: 'text-delta', text };
          await afterText?.();
        }
        yield {
          type: 'finish',
          finishReason: director ? 'tool-calls' : 'stop',
          totalUsage: {
            inputTokens: 0,
            outputTokens: 0,
            inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
          },
        };
      })(),
      usage: new Promise(() => {}),
    };
  });
}

afterEach(() => {
  stream.mockReset();
});

function execution() {
  const groups: OutputGroup[] = [];
  const controller = new AbortController();
  const options: TurnExecution = {
    acceptedSeq: 7,
    stop: controller.signal,
    timeoutMs: 10_000,
    append: async (group) => {
      groups.push(group);
      return { status: 'committed', seq: 7 + groups.length };
    },
  };
  return { groups, controller, options };
}

describe('server-owned Native turn', () => {
  it('commits ordered child output without a subscriber and keeps private Director state out', async () => {
    script([['Start', ' 🙂', ' here', '.'], ['Second']]);
    const { groups, options } = execution();
    const tail = await executeNativeTurn(prepare('discussion'), options);
    expect(tail).toBe(7 + groups.length);
    expect(new Set(groups.map((g) => g.id)).size).toBe(groups.length);
    const events = groups.flatMap((g) => g.events);
    expect(events.filter((e) => e.type === 'agent_start').map((e) => e.data.agentId)).toEqual([
      teacher.id,
      assistant.id,
    ]);
    const text = events.filter((e) => e.type === 'text');
    expect(text.map((e) => e.text).join('')).toBe('Start 🙂 here.Second');
    expect([...new Set(text.map((e) => e.agentId))]).toEqual([teacher.id, assistant.id]);
    const lengths = new Map<string, number>();
    for (const piece of text) {
      const start = lengths.get(piece.messageId) ?? 0;
      expect(piece.offset).toBe(start);
      lengths.set(piece.messageId, start + piece.text.length);
    }
    expect(lengths.size).toBe(2);
    expect(events.filter((e) => e.type === 'cue_user')).toHaveLength(1);
    expect(events.at(-1)?.type).toBe('generated');
    expect(events.filter((e) => e.type === 'generated')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'run_start' && e.parentAttempt)).toHaveLength(2);
    expect(events.filter((e) => e.type === 'tool_start')).toHaveLength(3);
    expect(events.filter((e) => e.type === 'tool_end')).toHaveLength(3);
    expect(JSON.stringify(events)).not.toMatch(
      /directorState|directorToolTrace|instruction|resultPreview/,
    );
  });

  it.each(['unknown', 'busy', 'revoked', 'conflict'] as const)(
    'stops on %s without resending',
    async (status) => {
      script([['Answer']]);
      const { options } = execution();
      const append = vi.fn(async () => ({ status }));
      await expect(executeNativeTurn(prepare(), { ...options, append })).rejects.toThrow(status);
      expect(append).toHaveBeenCalledTimes(1);
    },
  );

  it('does not silently remove whiteboard tools', async () => {
    const turn = prepare();
    turn.agents = [getBuiltInAgent('default-1')!];
    await expect(executeNativeTurn(turn, execution().options)).rejects.toThrow(/Whiteboard/);
    expect(stream).not.toHaveBeenCalled();
  });
  it('waits for the final write and never treats a lost acknowledgement as success', async () => {
    script([['First', ' second', ' third', ' fourth']]);
    const { groups, options } = execution();
    const run = executeNativeTurn(prepare(), {
      ...options,
      append: async (group, signal) => {
        const ack = await options.append(group, signal);
        return group.events.some((e) => e.type === 'generated') ? { status: 'unknown' } : ack;
      },
    });
    await expect(run).rejects.toThrow('unknown');
    expect(groups.filter((g) => g.events.some((e) => e.type === 'generated'))).toHaveLength(1);
    expect(groups.some((g) => g.events.filter((e) => e.type === 'text').length > 1)).toBe(true);
    expect(stream).toHaveBeenCalledTimes(3);
  });

  it('bounds a stalled write and ignores its late completion on stop', async () => {
    script([['Answer', ' more']]);
    const { controller, options } = execution();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const append = vi.fn(async (group: OutputGroup, signal: AbortSignal) => {
      if (group.events.some((e) => e.type === 'text')) {
        controller.abort(new Error('Stopped'));
        await blocked;
        signal.throwIfAborted();
      }
      return options.append(group, signal);
    });
    const run = executeNativeTurn(prepare(), { ...options, append });
    await expect(run).rejects.toThrow('Stopped');
    const calls = append.mock.calls.length;
    release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(append).toHaveBeenCalledTimes(calls);
    expect(append.mock.calls.flatMap(([g]) => g.events).some((e) => e.type === 'generated')).toBe(
      false,
    );
  });

  it('bounds the wait before first output even if the provider does not cooperate', async () => {
    stream.mockReturnValue({
      fullStream: (async function* () {
        await new Promise(() => {});
      })(),
      usage: new Promise(() => {}),
    });
    const { groups, options } = execution();
    await expect(executeNativeTurn(prepare(), { ...options, timeoutMs: 50 })).rejects.toThrow(
      'timed out',
    );
    expect(groups.flatMap((g) => g.events).some((e) => e.type === 'generated')).toBe(false);
  });

  it('accepts an intervening playback checkpoint when the writer confirms the group', async () => {
    script([['Answer']]);
    const { options } = execution();
    let tail = options.acceptedSeq;
    const append = async () => ({ status: 'committed' as const, seq: (tail += 2) });
    expect(await executeNativeTurn(prepare(), { ...options, append })).toBe(tail);
  });

  it('rejects a non-advancing sequence', async () => {
    script([['Answer']]);
    const append = vi.fn(async () => ({ status: 'committed' as const, seq: 7 }));
    await expect(executeNativeTurn(prepare(), { ...execution().options, append })).rejects.toThrow(
      /sequence/,
    );
    expect(append).toHaveBeenCalledTimes(1);
  });

  it('rejects oversized events without silently truncating the turn', async () => {
    script([['大'.repeat(35000)]]);
    const { groups, options } = execution();
    await expect(executeNativeTurn(prepare(), options)).rejects.toThrow(/too large/);
    expect(groups.flatMap((g) => g.events).some((e) => e.type === 'generated')).toBe(false);
  });

  it('publishes buffered text during a provider gap, before the speaker finishes', async () => {
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    script([['one', ' two', ' three']], () => paused);
    const { options, groups } = execution();
    const work = executeNativeTurn(prepare(), options);
    try {
      await vi.waitFor(
        () => {
          const events = groups.flatMap((g) => g.events);
          expect(
            events
              .filter((e) => e.type === 'text')
              .map((e) => e.text)
              .join(''),
          ).toBe('one two three');
          expect(events.some((e) => e.type === 'agent_end')).toBe(false);
        },
        { timeout: 3000 },
      );
    } finally {
      release();
      await work;
    }
  });

  it('does not report generation success when the Director provider fails', async () => {
    stream.mockReturnValue({
      fullStream: (async function* () {
        yield { type: 'error', error: new Error('provider failed') };
      })(),
      usage: new Promise(() => {}),
    });
    const { options, groups } = execution();
    await expect(executeNativeTurn(prepare(), options)).rejects.toThrow();
    expect(groups.flatMap((g) => g.events).some((e) => e.type === 'generated')).toBe(false);
  });

  it('keeps a confirmed generation marker if stop arrives during Director teardown', async () => {
    script([['Answer']]);
    const { controller, options, groups } = execution();
    const append: TurnExecution['append'] = (group, signal) => {
      const ack = options.append(group, signal);
      if (group.events.at(-1)?.type === 'generated') {
        // Stop after the executor has received this acknowledgement.
        void ack.then(() => queueMicrotask(() => controller.abort(new Error('late stop'))));
      }
      return ack;
    };
    const seq = await executeNativeTurn(prepare(), { ...options, append });
    expect(controller.signal.aborted).toBe(true);
    expect(seq).toBe(options.acceptedSeq + groups.length);
    expect(groups.at(-1)?.events.at(-1)?.type).toBe('generated');
  });

  it('splits buffered text by encoded bytes without changing message offsets', async () => {
    const parts = ['first', ...['甲', '乙', '丙', '丁'].map((letter) => letter.repeat(4000))];
    script([parts]);
    const { options, groups } = execution();
    await executeNativeTurn(prepare(), options);
    const textGroups = groups.filter((g) => g.events.some((e) => e.type === 'text'));
    expect(textGroups.length).toBeGreaterThanOrEqual(3);
    for (const group of groups)
      expect(Buffer.byteLength(JSON.stringify(group.events))).toBeLessThanOrEqual(32768);
    const chunks = textGroups.flatMap((g) => g.events).filter((e) => e.type === 'text');
    expect(chunks.map((c) => c.text).join('')).toBe(parts.join(''));
    let offset = 0;
    for (const chunk of chunks) {
      expect(chunk.offset).toBe(offset);
      offset += chunk.text.length;
    }
  });
});

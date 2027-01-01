import { describe, expect, it } from 'vitest';
import { Type } from 'typebox';
import { validateToolArguments, type AssistantMessage, type ToolCall } from '@earendil-works/pi-ai';
import {
  replayToolCallArguments,
  toolCallArguments,
  TOOL_ARGUMENTS_ERROR_KEY,
} from '@/lib/agent/runtime/tool-call-arguments';
import { createPartMapper, toModelMessages } from '@/lib/agent/runtime/stream-fn';
import { buildAskUserTool } from '@/lib/server/agent-runtime/ask-user';

function emptyPartial(): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'unknown' as never,
    provider: 'unknown' as never,
    model: 'test',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: 0,
  };
}

// A long argument string with an unescaped quote inside a string value.
const MALFORMED = `{"stageId":"s1","note":"${'x'.repeat(2000)} say "hi" here"}`;

describe('toolCallArguments', () => {
  it('passes plain objects through and parses JSON object strings', () => {
    const args = { a: 1 };
    expect(toolCallArguments(args)).toBe(args);
    expect(toolCallArguments('{"a":1}')).toEqual({ a: 1 });
    expect(toolCallArguments(undefined)).toEqual({});
    expect(toolCallArguments('  ')).toEqual({});
  });

  it('turns malformed JSON into {} plus a positioned diagnosis', () => {
    const args = toolCallArguments(MALFORMED);
    expect(Object.keys(args)).toEqual([TOOL_ARGUMENTS_ERROR_KEY]);
    const diagnosis = String(args[TOOL_ARGUMENTS_ERROR_KEY]);
    expect(diagnosis).toMatch(/^Tool arguments were not valid JSON \(/);
    expect(diagnosis).toMatch(/at position \d+ of \d+ chars/);
    expect(diagnosis).toContain(`of ${MALFORMED.length} chars`);
    expect(diagnosis).toContain('say \\"hi');
    expect(diagnosis).toContain('Check quote escaping inside string values');
    // The raw multi-KB payload is never echoed back whole.
    expect(diagnosis.length).toBeLessThan(400);
  });

  it('rejects non-object JSON values with a diagnosis', () => {
    expect(toolCallArguments('[1,2]')).toEqual({
      [TOOL_ARGUMENTS_ERROR_KEY]: 'Tool arguments must be a JSON object, got an array.',
    });
    expect(toolCallArguments(42)[TOOL_ARGUMENTS_ERROR_KEY]).toContain('a number');
  });

  it('replays a plain object without the diagnosis key', () => {
    expect(replayToolCallArguments(MALFORMED)).toEqual({});
    expect(replayToolCallArguments({ a: 1, [TOOL_ARGUMENTS_ERROR_KEY]: 'x' })).toEqual({ a: 1 });
    expect(replayToolCallArguments('{"a":1}')).toEqual({ a: 1 });
  });

  it('replays the same bytes before and after JSONB-style key reordering', () => {
    const inMemory = {
      studentFeedback: '原回答',
      reuseFeedback: true,
      details: { version: 3, path: 'PLAN.md' },
      steps: [{ z: 1, a: 2 }, 'next'],
    };
    const reloaded = {
      steps: [{ a: 2, z: 1 }, 'next'],
      details: { path: 'PLAN.md', version: 3 },
      reuseFeedback: true,
      studentFeedback: '原回答',
    };
    const original = JSON.stringify(inMemory);
    expect(JSON.stringify(inMemory)).not.toBe(JSON.stringify(reloaded));
    expect(JSON.stringify(replayToolCallArguments(inMemory))).toBe(
      JSON.stringify(replayToolCallArguments(reloaded)),
    );
    expect(replayToolCallArguments(inMemory)).toEqual(inMemory);
    expect(JSON.stringify(inMemory)).toBe(original);
  });

  it('retains data keys without changing prototypes while canonicalizing', () => {
    const args = JSON.parse('{"z":1,"__proto__":{"safe":"data"},"a":[2,1]}');
    const replay = replayToolCallArguments(args);
    expect(Object.hasOwn(replay, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(replay)).toBe(Object.prototype);
    expect(replay.a).toEqual([2, 1]);
    expect(JSON.stringify(replay)).toBe('{"__proto__":{"safe":"data"},"a":[2,1],"z":1}');
  });
});

describe('stream-fn tool-call arguments', () => {
  function mapCall(input: unknown, toolName = 'ask_user', invalid?: unknown) {
    const partial = emptyPartial();
    createPartMapper(partial, () => undefined).handle({
      type: 'tool-call',
      toolCallId: 'c1',
      toolName,
      input,
      invalid,
    });
    return partial.content[0] as ToolCall;
  }

  it('recovers one extra closing brace only on a new SDK-invalid ask_user call', () => {
    const args = { question: 'Print "}"?', options: [{ id: 'a', label: 'Yes }' }] };
    const json = JSON.stringify(args);
    const raw = json + '}';
    expect(mapCall(raw, 'ask_user', true).arguments).toEqual(args);
    expect(mapCall(json + ' \t}\r\n', 'ask_user', true).arguments).toEqual(args);
    expect(mapCall(json, 'ask_user', true).arguments).toEqual(args);
    expect(mapCall(args, 'ask_user', true).arguments).toBe(args);

    const diagnosis = toolCallArguments(raw);
    expect(diagnosis).toHaveProperty(TOOL_ARGUMENTS_ERROR_KEY);
    expect(mapCall(raw).arguments).toEqual(diagnosis);
    expect(mapCall(raw, 'ask_user', false).arguments).toEqual(diagnosis);
    expect(mapCall(raw, 'ask_user', 'true').arguments).toEqual(diagnosis);
    expect(mapCall(raw, 'write', true).arguments).toEqual(diagnosis);
    expect(replayToolCallArguments(raw)).toEqual({});
  });

  it.each(['{"q":"}', '{"q":1', '{}x}', '{}{}', '{}}}', '[]}', 'null}', '}', '{}}\u00a0'])(
    'keeps the original ask_user diagnosis for %j',
    (raw) => {
      const call = mapCall(raw, 'ask_user', true);
      expect(call.arguments).toHaveProperty(TOOL_ARGUMENTS_ERROR_KEY);
      expect(call.arguments).toEqual(toolCallArguments(raw));
    },
  );

  it('still requires the ask_user schema after recovery', () => {
    const call = mapCall('{"options":[]}}', 'ask_user', true);
    expect(call.arguments).toEqual({ options: [] });
    const tool = buildAskUserTool({ onUserQuestion: () => undefined });
    expect(() => validateToolArguments(tool, call)).toThrow(/question/);
  });

  it('stores an object for malformed tool input and surfaces the diagnosis on validation', () => {
    const partial = emptyPartial();
    const mapper = createPartMapper(partial, () => undefined);
    mapper.handle({ type: 'tool-call', toolCallId: 'c1', toolName: 'write', input: MALFORMED });
    const call = partial.content[0] as ToolCall;
    expect(typeof call.arguments).toBe('object');

    const tool = {
      name: 'write',
      description: 'test',
      parameters: Type.Object({ stageId: Type.String(), note: Type.String() }),
    };
    let message = '';
    try {
      validateToolArguments(tool, call);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('Validation failed for tool "write"');
    expect(message).toContain('Tool arguments were not valid JSON');

    // The next turn replays a plain object, never the raw string.
    const replayed = toModelMessages([partial]);
    const part = (replayed[0] as { content: Array<Record<string, unknown>> }).content[0]!;
    expect(part).toMatchObject({ type: 'tool-call', toolCallId: 'c1', input: {} });
  });

  it('replays legacy string arguments stored by older sessions as objects', () => {
    const partial = emptyPartial();
    partial.content.push({
      type: 'toolCall',
      id: 'c2',
      name: 'write',
      arguments: '{"stageId":"s1"}' as unknown as Record<string, unknown>,
    });
    const replayed = toModelMessages([partial]);
    const part = (replayed[0] as { content: Array<Record<string, unknown>> }).content[0]!;
    expect(part.input).toEqual({ stageId: 's1' });
  });
});

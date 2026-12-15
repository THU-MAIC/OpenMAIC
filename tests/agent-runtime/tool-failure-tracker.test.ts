import { describe, it, expect } from 'vitest';
import { ToolFailureTracker } from '@/lib/server/agent-runtime/tool-failure-tracker';
import { courseToolResult } from '@/lib/server/agent-runtime/course-tool-feedback';

const target = { stageId: 'a', op: 'delete', sceneId: 'quiz', order: 2 };
function call(
  tracker: ToolFailureTracker,
  args: unknown = target,
  details: unknown = { error: 'content-requires-insert' },
  toolName = 'edit_deck',
) {
  tracker.observe({ type: 'tool_execution_start', toolCallId: 'id', toolName, args });
  return tracker.observe({
    type: 'tool_execution_end',
    toolCallId: 'id',
    toolName,
    result: { details },
    isError: details !== null,
  });
}
describe('tool failure diagnostics', () => {
  it('groups the 58 historical delete failures despite irrelevant defaults and reads', () => {
    const tracker = new ToolFailureTracker();
    const results = Array.from({ length: 58 }, (_, i) => {
      call(tracker, { stageId: 'a' }, null, 'list_scenes');
      return call(tracker, {
        ...target,
        title: String(i),
        type: 'quiz',
        orderedIds: [],
        atOrder: i,
        ...(i % 2 ? { content: {}, actions: [] } : {}),
      });
    });
    expect(new Set(results.map((r) => r?.fingerprint)).size).toBe(1);
    expect(results.filter((r) => r?.repeated)).toHaveLength(57);
    expect(results.at(-1)).toMatchObject({ category: 'validation', occurrences: 58 });
  });
  it('separates targets, codes, changes and user requests', () => {
    const tracker = new ToolFailureTracker();
    call(tracker);
    for (const diff of [
      { sceneId: 'other' },
      { stageId: 'b' },
      { order: 1 },
      { content: { html: 'fix' } },
    ])
      expect(call(tracker, { ...target, ...diff })?.occurrences).toBe(1);
    expect(call(tracker, target, { error: 'page-not-found' })?.occurrences).toBe(1);
    call(tracker, { stageId: 'b' }, null, 'generate_scene');
    expect(call(tracker)?.occurrences).toBe(2);
    call(tracker, { stageId: 'a' }, null, 'generate_scene');
    expect(call(tracker)?.occurrences).toBe(1);
    tracker.observe({
      type: 'message_end',
      message: { role: 'user', content: 'again', timestamp: 3 },
    });
    expect(call(tracker)?.occurrences).toBe(1);
  });
  it('sorts nested keys but retains corrections, including empty strings', () => {
    const tracker = new ToolFailureTracker();
    const patch = (op: unknown) =>
      call(tracker, { ops: [op] }, { error: 'anchor-not-found' }, 'patch_stage');
    patch({ text: 'a', newText: '' });
    expect(patch({ newText: '', text: 'a' })?.occurrences).toBe(2);
    expect(patch({ text: 'a' })?.occurrences).toBe(1);
  });
  it.each([
    [{ error: 'invalid-insert-payload' }, 'content'],
    [{ statusCode: 401 }, 'authentication'],
    [{ reason: 'missing-model' }, 'configuration'],
    [{ error: 'write-unconfirmed' }, 'persistence'],
    [{ reason: 'timeout' }, 'transient'],
    [{ status: 429 }, 'rate-limit'],
    [{ failed: [{ reason: 'RATE_LIMITED' }] }, 'rate-limit'],
    [{ error: 'PRIVATE' }, 'unknown'],
  ] as const)('classifies %j without retaining text', (details, category) => {
    const result = call(new ToolFailureTracker(), { text: 'PRIVATE' }, details);
    expect(result?.category).toBe(category);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });
  it('pairs concurrent results by id and reads structured feedback', () => {
    const tracker = new ToolFailureTracker();
    const toolName = 'patch_stage';
    const result = courseToolResult(
      { success: false, operation: toolName, code: 'anchor-not-found' },
      {},
      'notice',
    );
    for (const id of ['1', '2', '3'])
      tracker.observe({
        type: 'tool_execution_start',
        toolName,
        toolCallId: id,
        args: { sceneId: id === '2' ? 'b' : 'a' },
      });
    const end = (toolCallId: string) =>
      tracker.observe({ type: 'tool_execution_end', toolName, toolCallId, isError: true, result });
    expect(end('3')?.category).toBe('reference');
    expect(end('1')?.occurrences).toBe(2);
    expect(end('2')?.occurrences).toBe(1);
    expect(end('2')).toBeUndefined();
  });
});

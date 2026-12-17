import { expect, it } from 'vitest';
import { retryQuestion } from '@/lib/server/agent-runtime/course-retry';
import { ToolFailureTracker } from '@/lib/server/agent-runtime/tool-failure-tracker';

function simulate(toolName: string, error: string, attempts: number, vary = false) {
  const tracker = new ToolFailureTracker();
  for (let i = 1; i <= attempts; i++) {
    const toolCallId = String(i);
    tracker.observe({
      type: 'tool_execution_start',
      toolName,
      toolCallId,
      args:
        toolName === 'list_scenes'
          ? { stageId: 'a' }
          : {
              stageId: 'a',
              op: 'delete',
              order: 2,
              sceneId: vary ? toolCallId : 'quiz',
              title: toolCallId,
            },
    });
    const failure = tracker.observe({
      type: 'tool_execution_end',
      toolName,
      toolCallId,
      isError: true,
      result: { details: { error } },
    })!;
    const question = retryQuestion(toolName, failure, 'es-MX');
    if (question) return { i, question };
  }
}
it('pauses on the second equivalent failure without automatic confirmation', () => {
  const paused = simulate('edit_deck', 'content-requires-insert', 58);
  expect(paused?.i).toBe(2);
  expect(paused?.question.question).toContain('argumentos inválidos');
  expect(paused?.question.options?.some((o) => o.recommended)).toBe(false);
});
it('permits corrections but caps changed arguments', () => {
  expect(simulate('edit_deck', 'page-not-found', 58, true)?.i).toBe(4);
  expect(simulate('web_search', 'timeout', 5)).toBeUndefined();
  expect(simulate('list_scenes', 'timeout', 2)?.i).toBe(2);
});
it.each(['write-unconfirmed', 'timeout', '429', 'missing-api-key', '401', 'unknown'])(
  'pauses before replaying %s',
  (code) => {
    expect(simulate('generate_scene', code, 1)?.i).toBe(1);
  },
);

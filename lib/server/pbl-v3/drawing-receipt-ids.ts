import type { AfterToolCallContext, BeforeToolCallContext } from '@earendil-works/pi-agent-core';

function startsPage(call: BeforeToolCallContext['toolCall']) {
  return call.name.startsWith('wb_draw_') && call.arguments?.newPage === true;
}

// Each call ID has one position in the transcript. A successful redraw must not
// replace a failed receipt at its old position, even when a worker resumes.
export function drawingReceiptIds() {
  const completed = new WeakMap<
    AfterToolCallContext['assistantMessage'],
    Set<AfterToolCallContext['toolCall']>
  >();
  return {
    afterToolCall({ assistantMessage, toolCall, isError }: AfterToolCallContext) {
      if (isError || !toolCall.name.startsWith('wb_draw_')) return;
      const calls = completed.get(assistantMessage) ?? new Set();
      calls.add(toolCall);
      completed.set(assistantMessage, calls);
    },
    async beforeToolCall({ assistantMessage, toolCall, context }: BeforeToolCallContext) {
      if (!toolCall.name.startsWith('wb_') || toolCall.name === 'wb_read') return;
      const drawing = toolCall.name.startsWith('wb_draw_');
      if (drawing) {
        for (let i = context.messages.length - 1; i >= 0; i--) {
          const message = context.messages[i]!;
          if (message.role === 'user') break;
          if (
            message.role === 'toolResult' &&
            message.toolCallId === toolCall.id &&
            message.toolName.startsWith('wb_draw_') &&
            message.isError
          )
            return usedId();
        }
      }
      // Immediate SDK argument errors do not run afterToolCall.
      const successes = completed.get(assistantMessage);
      let missingPage = false;
      for (const part of assistantMessage.content) {
        if (part === toolCall) break;
        if (part.type !== 'toolCall') continue;
        if (drawing && part.id === toolCall.id && !successes?.has(part)) return usedId();
        if (startsPage(part)) missingPage = !successes?.has(part);
      }
      // The remaining writes in this batch were composed for the requested page.
      // Only an acknowledged opening stroke makes that page safe to mutate.
      if (missingPage && !startsPage(toolCall))
        return {
          block: true,
          reason:
            'The replacement page was not confirmed. Read the saved board. If the old page is still current, retry with newPage: true on the new title or first visible stroke, then draw its contents.',
        };
    },
  };
}

function usedId() {
  return {
    block: true,
    reason:
      'This call ID already identifies a failed drawing. Use a new call ID for the correction.',
  };
}

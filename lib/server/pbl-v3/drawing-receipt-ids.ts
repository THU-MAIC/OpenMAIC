import type { AfterToolCallContext, BeforeToolCallContext } from '@earendil-works/pi-agent-core';

// Each call ID has one position in the transcript. A successful redraw must not
// replace a failed receipt at its old position, even when a worker resumes.
export function drawingReceiptIds() {
  const completed = new WeakMap<AfterToolCallContext['assistantMessage'], Set<string>>();
  return {
    afterToolCall({ assistantMessage, toolCall, isError }: AfterToolCallContext) {
      if (isError || !toolCall.name.startsWith('wb_draw_')) return;
      const ids = completed.get(assistantMessage) ?? new Set<string>();
      ids.add(toolCall.id);
      completed.set(assistantMessage, ids);
    },
    async beforeToolCall({ assistantMessage, toolCall, context }: BeforeToolCallContext) {
      if (!toolCall.name.startsWith('wb_draw_')) return;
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
      // Immediate SDK argument errors do not run afterToolCall.
      for (const part of assistantMessage.content) {
        if (part === toolCall) break;
        if (
          part.type === 'toolCall' &&
          part.id === toolCall.id &&
          !completed.get(assistantMessage)?.has(part.id)
        )
          return usedId();
      }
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

import type { AfterToolCallContext, BeforeToolCallContext } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { renderedNarrationText } from '@/lib/pbl/v3/narration-speech';

function phrase(text: unknown) {
  return typeof text === 'string'
    ? renderedNarrationText(text).normalize('NFC').trim().replace(/\s+/gu, ' ')
    : '';
}

/** Pi adds receipts to the context only after the whole batch. Include its already
 * committed siblings when checking the order in one assistant message. */
export function boardIllustrationOrder() {
  const receipts = new WeakMap<AssistantMessage, Map<string, boolean>>();
  function record(message: AssistantMessage, id: string, succeeded: boolean) {
    const saved = receipts.get(message) ?? new Map<string, boolean>();
    saved.set(id, succeeded);
    receipts.set(message, saved);
  }

  return {
    afterToolCall({ assistantMessage, toolCall, isError }: AfterToolCallContext) {
      if (toolCall.name.startsWith('wb_draw_')) record(assistantMessage, toolCall.id, !isError);
    },

    async beforeToolCall({ assistantMessage, toolCall, context }: BeforeToolCallContext) {
      if (!toolCall.name.startsWith('wb_draw_')) return;
      const messages = context.messages.slice(
        context.messages.findLastIndex((m) => m.role === 'user') + 1,
      );
      // A resumed worker also sees the durable responses to earlier requests.
      let source: AssistantMessage | undefined;
      for (const message of messages) {
        if (message.role === 'assistant') source = message;
        if (source && message.role === 'toolResult' && message.toolName.startsWith('wb_draw_'))
          record(source, message.toolCallId, !message.isError);
      }
      const presented = new Set<string>();
      let previous: ToolCall | undefined;
      let reusedFailure = false;
      let words: string[] = [];
      for (const message of messages) {
        if (message.role !== 'assistant') continue;
        for (const part of message.content) {
          if (message === assistantMessage && part === toolCall) break;
          if (part.type === 'text' && part.text.trim()) words.push(part.text);
          if (part.type !== 'toolCall' || !part.name.startsWith('wb_draw_')) continue;
          const succeeded = receipts.get(message)?.get(part.id);
          if (part.id === toolCall.id && succeeded === false) reusedFailure = true;
          if (succeeded && !presented.has(part.id)) {
            presented.add(part.id);
            previous = part;
            words = [];
          }
        }
      }
      // The native store returns the original receipt for a repeated successful call.
      if (presented.has(toolCall.id)) return;
      // The conversation pairs a durable receipt with its original call position.
      // Replacing a failed receipt there would show the new drawing before its introduction.
      if (reusedFailure)
        return {
          block: true,
          reason:
            'This ID already identifies a failed drawing. Make a new drawing call for the newly introduced illustration.',
        };
      // The first illustration may itself be the visual example the learner requested.
      if (!previous) return;
      const quote = phrase(toolCall.arguments.illustrationQuote);
      if (
        quote &&
        (quote === phrase(previous.arguments.illustrationQuote) ||
          words.map(phrase).join(' ').includes(quote))
      )
        return;
      record(assistantMessage, toolCall.id, false);
      return {
        block: true,
        reason:
          'This drawing was not saved. Introduce the new idea in your learner-facing reply, then retry this drawing. Use illustrationQuote to quote a short phrase from that introduction. Reuse the same quote only for more elements of that illustration.',
      };
    },
  };
}

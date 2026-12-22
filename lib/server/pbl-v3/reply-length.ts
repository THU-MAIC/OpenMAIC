import type { Context } from '@earendil-works/pi-ai';
import { renderedNarrationText } from '@/lib/pbl/v3/narration-speech';
import { textUnits } from '@/lib/video-export/text-units';
import type { TeachingHistoryWindow } from './teaching-context';
import type { TeachingPromptInput } from './teaching-prompt';

/** Reading space for a whole learner-facing turn, including prose preceding tool calls. */
export interface ReplyLength {
  target: number;
  ceiling: number;
}

export function teachingReplyLength(input: TeachingPromptInput): ReplyLength {
  if (input.repairEvaluationId) return { target: 150, ceiling: 330 };
  if (!(input.automaticEntry || input.resumingOpening)) return { target: 120, ceiling: 300 };
  if (input.stage.kind === 'dialogue') {
    // A single example can introduce several choices. More required choices and milestones
    // still need room even when the learner has never opened the full project outline.
    const extra =
      Math.min(4, Math.max(0, input.milestone.decisions.length - 1)) * 36 +
      Math.min(3, Math.max(0, input.definition.milestones.length - 1)) * 24;
    return { target: 240 + extra, ceiling: 400 + extra };
  }
  if (input.stage.kind === 'produce') return { target: 180, ceiling: 340 };
  return { target: 200, ceiling: 380 };
}

export function replyLengthInstruction(context: Context, window: TeachingHistoryWindow): string {
  if (!window.replyLength) return '';
  const active = context.messages.slice(
    context.messages.findLastIndex((m) => m.role === 'user') + 1,
  );
  const displayed = active.flatMap((m) =>
    m.role === 'assistant' ? m.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])) : [],
  );
  // An interrupted reply can contain frames still present in history as well as stripped
  // frames. The stitched transcript displays each once. Removed continuation text also counts.
  if (window.deliveredReply) displayed.push(window.deliveredReply);
  const retained = new Set(displayed);
  for (const text of window.interruptedReply?.text ?? [])
    if (!retained.has(text)) displayed.push(text);
  const used = Math.ceil(
    displayed.reduce((n, text) => n + textUnits(renderedNarrationText(text)), 0),
  );
  const { target, ceiling } = window.replyLength;
  const remaining = Math.max(0, ceiling - used);
  return `\nLearner-facing prose for this whole reply: aim for ${target} Chinese characters (or about ${Math.round(target / 3)} English words; equivalent reading length in other languages). Allow up to ${ceiling} reading units, with ${remaining} remaining. One Chinese character or two Latin characters is one unit. Keep a short answer direct. For a walkthrough or multipart answer, keep the headings and the example, list or diagram that makes the explanation clear. Use extra space when needed to cover each required point, its evidence and the next action. Keep the drawing or file pointer the step calls for and keep the saved work complete. End when the learner has what they need. Never restate text already delivered to fill a target.`;
}

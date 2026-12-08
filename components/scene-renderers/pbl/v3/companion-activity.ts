import type { LearningView } from '@/lib/pbl/v3/types';
import type { useNarration } from './use-narration';

type ActivityView = Pick<LearningView, 'activeTeachingTurn' | 'conversation' | 'role' | 'roleRun'>;
type Playback = Pick<
  ReturnType<typeof useNarration>,
  'audio' | 'paused' | 'playing' | 'speaker'
> & {
  audible: boolean;
  retryingNarration?: boolean;
};

export interface CompanionActivity {
  model: 'preparing' | 'thinking' | 'replying' | 'processing' | null;
  narration: 'speaking' | 'paused' | 'retryingSpeech' | null;
}

function modelActivity(
  view: ActivityView,
  pendingAction?: string | null,
): CompanionActivity['model'] {
  const status = view.roleRun?.status;
  if (status === 'queued') return 'preparing';
  if (status !== 'running') {
    return pendingAction === 'chat' || pendingAction === 'begin' || pendingAction === 'retry'
      ? 'preparing'
      : null;
  }

  const turn = view.activeTeachingTurn;
  const reply = view.conversation?.findLast((entry) => entry.currentStage);
  const part = reply?.parts.at(-1);
  if (
    !turn ||
    !reply ||
    reply.speaker !== view.role ||
    reply.status !== 'running' ||
    !reply.id.startsWith(`${turn.sessionId}:`) ||
    !part ||
    part.kind === 'tool' ||
    !part.streaming ||
    (part.kind === 'text' && !part.text.trim()) ||
    // A retry keeps its original learner inputId. Its first new assistant message must
    // start after the retry event, just as a normal reply must start after its user input.
    part.messageId === undefined ||
    part.messageId <= turn.inputSeq
  ) {
    return 'processing';
  }
  if (part.kind === 'text') return 'replying';
  return part.endedAt === undefined ? 'thinking' : 'processing';
}

export function companionActivity(
  view: ActivityView,
  playback?: Playback,
  pendingAction?: string | null,
): CompanionActivity {
  let narration: CompanionActivity['narration'] = null;
  if (playback && playback.speaker === view.role) {
    if (playback.retryingNarration && playback.audible) narration = 'retryingSpeech';
    else if (!playback.playing) narration = null;
    else if (playback.paused) narration = 'paused';
    else if (playback.audible && playback.audio === 'playing') narration = 'speaking';
  }
  return { model: modelActivity(view, pendingAction), narration };
}

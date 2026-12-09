'use client';

import { useLayoutEffect, useMemo, type ReactNode, type RefObject } from 'react';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { NarrationProgress, NarrationTarget } from '@/lib/pbl/v3/narration';
import { stageCompletionCopy } from '@/lib/pbl/v3/presentation';
import type { LearningView } from '@/lib/pbl/v3/types';
import { Narrated, type useNarration } from './use-narration';

type Delivery = ReturnType<typeof useNarration>;
export type ReadingState = 'idle' | 'reading' | 'paused';
export type NarrationCommands = Pick<Delivery, 'togglePause' | 'beginRetry' | 'beginQuestion'>;

interface Controls {
  narrationCommand?: RefObject<NarrationCommands | null>;
  onReading?: (state: ReadingState) => void;
}

function ReadingControls({
  narrationCommand: commandRef,
  onReading,
  delivery,
}: Controls & { delivery: Delivery }) {
  const { togglePause, beginRetry, beginQuestion, canPauseReading, paused } = delivery;
  useLayoutEffect(() => {
    if (!commandRef) return;
    commandRef.current = { togglePause, beginRetry, beginQuestion };
    return () => {
      commandRef.current = null;
    };
  }, [commandRef, togglePause, beginRetry, beginQuestion]);
  useLayoutEffect(() => {
    onReading?.(paused ? 'paused' : canPauseReading ? 'reading' : 'idle');
    return () => onReading?.('idle');
  }, [onReading, canPauseReading, paused]);
  return null;
}

/** The transcript and all three companion layouts share the same reader. A classroom
 * without a board uses it for text only and keeps its existing silent presentation. */
export function TeachingDelivery({
  view,
  exitDisabled,
  onTold,
  onBoard,
  onPoint,
  canPointAt,
  narrationCommand,
  onReading,
  children,
}: Controls & {
  view: LearningView;
  exitDisabled: boolean;
  onTold?: (progress: NarrationProgress | null) => void;
  onBoard?: (visible: boolean) => void;
  onPoint?: (target: NarrationTarget | null) => void;
  canPointAt?: (target: NarrationTarget) => boolean;
  children?: (delivery: Delivery) => ReactNode;
}) {
  const { t } = useI18n();
  const fourStage = view.state.journey === 'four-stage';
  const conversation = useMemo(
    () => view.conversation?.filter((entry) => entry.currentStage) ?? [],
    [view.conversation],
  );
  const { milestoneId, stageIndex } = view.state.position;
  const completion = stageCompletionCopy(view, t, exitDisabled);
  return (
    <Narrated
      conversation={conversation}
      stageKey={`${view.id}:${milestoneId}:${stageIndex}:${view.role ?? ''}`}
      journey={view.state.journey}
      turnRef={fourStage ? view.activeTeachingTurn : undefined}
      speechEnabled={!!view.explainBoard}
      files={view.files}
      roleVoices={view.roleVoices}
      onBoard={onBoard}
      onPoint={onPoint}
      canPointAt={canPointAt}
      versionedBoard={!!view.explainBoard?.delivery}
      onTold={onTold}
      nextActionLabel={completion.afterMention?.label}
      completionConfirmation={completion.confirmation}
      nextInstruction={completion.instruction}
    >
      {(delivery) => (
        <>
          <ReadingControls
            delivery={delivery}
            narrationCommand={narrationCommand}
            onReading={onReading}
          />
          {children?.(delivery)}
        </>
      )}
    </Narrated>
  );
}

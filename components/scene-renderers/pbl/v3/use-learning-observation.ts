'use client';
import { useCallback, useRef, useState } from 'react';
import type { LearningView } from '@/lib/pbl/v3/types';
import type { LearningWorkbench } from '@/lib/pbl/v3/workbench';
import type { LearningSnapshot } from '@/lib/pbl/v3/event-stream';

/** A stream opened before the four-stage rename can still send the shared plan label. */
function currentStepLabels(view: LearningView): LearningView {
  if (view.state.journey !== 'four-stage') return view;
  const milestones = view.milestones;
  const board = view.explainBoard;
  let result = view;
  if (milestones?.some((milestone) => milestone.stages.includes('plan'))) {
    result = {
      ...result,
      milestones: milestones.map((milestone) => ({
        ...milestone,
        stages: milestone.stages.map((step) => (step === 'plan' ? 'planImplementation' : step)),
      })),
    };
  }
  if (board?.pages?.some((page) => page.step === 'plan')) {
    result = {
      ...result,
      explainBoard: {
        ...board,
        pages: board.pages.map((page) =>
          page.step === 'plan' ? { ...page, step: 'planImplementation' } : page,
        ),
      },
    };
  }
  return result;
}

/** HTTP reads capture their baseline before awaiting; SSE replaces that baseline. */
export function useLearningObservation() {
  const [view, setView] = useState<LearningView | null>(null);
  const [workbench, setWorkbench] = useState<LearningWorkbench | null>(null);
  const latestView = useRef<LearningView | null>(null);
  const acceptView = useCallback((next: LearningView) => {
    const accepted = currentStepLabels(next);
    latestView.current = accepted;
    setView(accepted);
  }, []);
  const updateView = useCallback(
    (next: LearningView, baseline = latestView.current) => {
      const current = latestView.current;
      if (!current || current.id !== next.id) return false;
      const activity = next.activitySequence ?? 0;
      const previousActivity = current.activitySequence ?? 0;
      // A deleted role loses its transcript cursor without changing the study revision.
      // Rebinding it commits a new revision, so an older live frame cannot revive it.
      const missing = next.roleRun?.status === 'missing';
      const wasMissing = current.roleRun?.status === 'missing';
      if (
        next.revision < current.revision ||
        (next.revision === current.revision &&
          (wasMissing !== missing
            ? wasMissing
            : activity < previousActivity ||
              (activity === previousActivity && current !== baseline)))
      )
        return false;
      acceptView(next);
      return true;
    },
    [acceptView],
  );
  const receive = useCallback(
    (snapshot: LearningSnapshot) => {
      // Never combine an accepted learning view with a rejected workspace snapshot.
      if (updateView(snapshot.view)) setWorkbench(snapshot.workbench);
    },
    [updateView],
  );
  const openView = useCallback(
    (next: LearningView, baseline = latestView.current) => {
      if (latestView.current?.id === next.id) {
        updateView(next, baseline);
        return;
      }
      if (latestView.current && latestView.current.id !== baseline?.id) return;
      acceptView(next);
      setWorkbench(null);
    },
    [acceptView, updateView],
  );
  return { view, workbench, latestView, updateView, receive, openView };
}

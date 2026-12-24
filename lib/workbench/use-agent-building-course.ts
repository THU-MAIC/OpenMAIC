'use client';

/**
 * Whether a live Workbench agent run is writing this course right now.
 *
 * Same signals the classroom already uses to hold back the course-end overlay:
 * the attached conversation's current answer (`sessionBuildsCourse`), or — when
 * another conversation produced this course — that producer still running.
 */

import { useStageStore } from '@/lib/store/stage';
import { producerSessionRunning, useRunningSessions } from '@/lib/workbench/running-sessions';
import { sessionBuildsCourse, useWorkbenchStore } from '@/lib/workbench/session-store';

export function useAgentBuildingCourse(stageId: string | null | undefined): boolean {
  const attachedRunBuilding = useWorkbenchStore((s) => sessionBuildsCourse(s, stageId));
  const attachedSessionId = useWorkbenchStore((s) => s.sessionId);
  const outlineProducerRef = useStageStore((s) => s.outlineProducerRef);
  const producerBuilding = useRunningSessions((s) =>
    producerSessionRunning(s.ids, outlineProducerRef, attachedSessionId),
  );
  return attachedRunBuilding || producerBuilding;
}

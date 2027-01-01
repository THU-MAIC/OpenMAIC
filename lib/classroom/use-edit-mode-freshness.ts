'use client';

import { useState } from 'react';

import { useStageStore } from '@/lib/store/stage';
import { useAgentBuildingCourse } from '@/lib/workbench/use-agent-building-course';
import { useStageFreshnessSync } from '@/lib/workbench/use-workbench-session';

/**
 * The freshness sync for the standalone classroom page, while it is in Edit. A
 * save writes this tab's copy of the scene, so the copy must not lag behind the
 * server; playback writes no course content and stays out of it, as does a viewer
 * who cannot edit. The workspace pane is left to the sync its host runs.
 *
 * It also runs once an agent was seen writing the course: the learner waiting on
 * the last page goes on when the next one lands. It stays on when the agent
 * ends, since its last page may be read only after that.
 */
export function useEditModeFreshness(classroomId: string, variant: 'page' | 'pane'): void {
  const editing = useStageStore(
    (state) => state.mode === 'edit' && !state.readOnly && state.stage?.id === classroomId,
  );
  const building = useAgentBuildingCourse(classroomId);
  const [builtCourseId, setBuiltCourseId] = useState<string | null>(null);
  if (building && builtCourseId !== classroomId) setBuiltCourseId(classroomId);
  const follows = editing || builtCourseId === classroomId;
  useStageFreshnessSync(variant === 'page' && follows ? classroomId : null);
}

'use client';

import { useCallback, useEffect, useState } from 'react';

import { clearNarrationAllocations } from '@/lib/audio/narration-allocations';
import {
  noteStageGenerationOwnership,
  useMayGenerateForStage,
} from '@/lib/classroom/generation-permission';
import { fetchStageMeta } from '@/lib/classroom/stage-meta-client';
import {
  classroomGenerationOwnership,
  noteStageOwnership,
  retryWhileOwnershipUnresolved,
  type ClassroomGenerationOwnership,
} from '@/lib/classroom/stage-ownership-signal';
import { clearPendingMediaAllocations } from '@/lib/media/pending-media-allocations';
import { useCanvasStore } from '@/lib/store/canvas';
import { useMediaGenerationStore } from '@/lib/store/media-generation';
import { useStageStore } from '@/lib/store';
import { useWhiteboardHistoryStore } from '@/lib/store/whiteboard-history';

type ClassroomSurfaceVariant = 'page' | 'pane';

interface ClassroomSessionOptions {
  readonly classroomId: string;
  readonly variant: ClassroomSurfaceVariant;
}

interface ClassroomSession {
  readonly checkingAccess: boolean;
  readonly mayGenerate: boolean;
  readonly refreshOwnership: (isCurrent: () => boolean) => void;
}

/**
 * Own the state that belongs to one mounted course, independently of whether
 * the shared classroom surface is hosted by the standalone page or workspace.
 */
export function useClassroomSession({
  classroomId,
  variant,
}: ClassroomSessionOptions): ClassroomSession {
  // Playback restores its board on mount. Let the first access check finish
  // before that happens, even when it takes longer than the save debounce.
  const [checkedId, setCheckedId] = useState<string | null>(null);
  const mayGenerate = useMayGenerateForStage(classroomId);

  const refreshOwnership = useCallback(
    (isCurrent: () => boolean) => {
      if (!isCurrent()) return;

      const askOwnership = async (): Promise<ClassroomGenerationOwnership> => {
        try {
          const result = await fetchStageMeta(classroomId);
          if (!isCurrent()) return 'unresolved';
          const ownership = classroomGenerationOwnership(result);
          noteStageGenerationOwnership(classroomId, ownership);

          // Both surfaces share the stage store and its save queue.
          // Fail closed when the sidecar is unavailable so playback cannot
          // write before ownership is confirmed; a retry that resolves
          // `isOwner: true` restores editability. Leave `'absent'` untouched
          // so deployments without server persistence stay editable.
          if (useStageStore.getState().stage?.id === classroomId) {
            if (result.outcome === 'found') {
              useStageStore.getState().setViewerAccess({ isOwner: result.meta.isOwner });
            } else if (result.outcome === 'unavailable') {
              useStageStore.getState().setViewerAccess({ isOwner: false });
            }
          }
          if (variant === 'page') {
            if (result.outcome === 'found') {
              noteStageOwnership(classroomId, true, { isOwner: result.meta.isOwner });
            } else if (result.outcome === 'unavailable') {
              noteStageOwnership(classroomId, false, null);
            } else {
              noteStageOwnership(classroomId, true, null);
            }
          }
          return ownership;
        } catch {
          if (!isCurrent()) return 'unresolved';
          noteStageGenerationOwnership(classroomId, 'unresolved');
          if (useStageStore.getState().stage?.id === classroomId) {
            useStageStore.getState().setViewerAccess({ isOwner: false });
          }
          if (variant === 'page') noteStageOwnership(classroomId, false, null);
          return 'unresolved';
        } finally {
          if (isCurrent()) setCheckedId(classroomId);
        }
      };

      void retryWhileOwnershipUnresolved(askOwnership, { isCurrent });
    },
    [classroomId, variant],
  );

  useEffect(() => {
    // A course must earn its own ownership answer. It must not inherit one
    // from a prior mount of the same surface.
    noteStageGenerationOwnership(classroomId, 'unresolved');

    const mediaStore = useMediaGenerationStore.getState();
    mediaStore.revokeObjectUrls();
    useMediaGenerationStore.setState({ tasks: {} });
    clearPendingMediaAllocations(classroomId);
    clearNarrationAllocations(classroomId);
    useWhiteboardHistoryStore.getState().clearHistory();
    useCanvasStore.getState().resetCanvasState();
  }, [classroomId]);

  return { checkingAccess: checkedId !== classroomId, mayGenerate, refreshOwnership };
}

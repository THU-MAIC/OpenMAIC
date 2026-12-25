'use client';

import { useEffect } from 'react';

import { runIdOfCourse } from '@/lib/generation-run-client/run-id';
import { useStageStore } from '@/lib/store/stage';
import { OwnerSessionClient } from '@/lib/workbench/owner-session-client';
import type { ProHomeSessionItem } from '@/lib/workbench/pro-home-data';
import { useRunningSessions } from '@/lib/workbench/running-sessions';
import { workbenchSessions } from '@/lib/workbench/session-client';
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';

/**
 * Whether the conversation that makes the course is running, for the standalone
 * classroom page. The workspace knows it from its list of conversations; here
 * only the one conversation is read, whenever it changes. It is private to the
 * course's owner, so nobody else asks for it.
 */
export function useProducerConversation({
  classroomId,
  enabled,
}: {
  readonly classroomId: string;
  readonly enabled: boolean;
}): void {
  const producer = useStageStore((s) =>
    s.stage?.id === classroomId &&
    s.outlineProducer === 'server-job' &&
    !runIdOfCourse(s.outlineProducer, s.outlineProducerRef)
      ? s.outlineProducerRef
      : null,
  );
  const sessionId = enabled ? producer : null;
  const setRunningSessions = useRunningSessions((s) => s.setFromSessions);

  useEffect(() => {
    if (!sessionId) return;
    const client = new OwnerSessionClient({
      fetchSessions: () => readConversation(sessionId),
      onSessions: setRunningSessions,
      onState: () => {},
    });
    client.start();
    return () => {
      client.stop();
      setRunningSessions([]);
    };
  }, [sessionId, setRunningSessions]);
}

/** The conversation as a list, empty once it was deleted. */
async function readConversation(id: string): Promise<ProHomeSessionItem[]> {
  try {
    const { courseId, activityAt, ...session } = await workbenchSessions.getSnapshot(id);
    return [{ ...session, stageId: courseId, updatedAt: activityAt }];
  } catch (error) {
    if (error instanceof RuntimeApiError && error.code === 'NOT_FOUND') return [];
    throw error;
  }
}

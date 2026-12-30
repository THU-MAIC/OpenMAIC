import type { FinishAgentSessionPatch } from '@openmaic/storage';
import type { OwnerPrincipal } from '@/lib/server/identity/types';

export interface Operation {
  readonly ownerId: string;
  readonly operationId: string;
}

export interface CourseTask extends Operation {
  readonly mode: 'create';
  readonly text: string;
  /** Optional unoccupied ID for the new course. */
  readonly stageId?: string;
}

export interface CourseTaskReceipt extends Operation {
  readonly sessionId: string;
  readonly stageId: string;
  readonly state: 'queued' | 'running' | 'completed' | 'failed';
  readonly total?: number;
  readonly summary?: FinishAgentSessionPatch['courseSummary'];
  readonly errorCode?: string;
}

/** Trusted, non-secret references. Never populated from the model or message attributes. */
export interface CourseTaskBinding extends Operation {
  readonly sessionId: string;
  readonly stageId: string;
  readonly mode: 'create';
  readonly authorizationRef: string;
  readonly policy: 'single-course-v1';
}

export interface CourseTaskHost {
  selectPolicy(
    principal: OwnerPrincipal,
    task: CourseTask,
  ): Promise<{ policy: 'single-course-v1'; authorizationRef: string } | null>;
  authorizeExecution(binding: CourseTaskBinding): Promise<boolean>;
  /** Opt in per binding and capability. Includes reuse of media on this course. */
  authorizeMedia?(binding: CourseTaskBinding, kind: 'image' | 'tts'): Promise<boolean>;
}

export class CourseTaskError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

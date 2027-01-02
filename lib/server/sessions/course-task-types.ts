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
  /** Wall-clock budget of the whole operation, in milliseconds. */
  readonly timeBudgetMs?: number;
}

export interface CourseTaskReceipt extends Operation {
  readonly sessionId: string;
  readonly stageId: string;
  readonly state: 'queued' | 'running' | 'completed' | 'failed';
  readonly total?: number;
  readonly summary?: {
    slides: number;
    quizzes: number;
    interactive: number;
    speech: number;
    images: number;
    voiced: number;
    imageEnabled: boolean;
    ttsEnabled: boolean;
  };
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
  /** Only for bindings served exclusively by an isolated player. The host
   * must sandbox untrusted scripts with an opaque origin, block external
   * requests and navigation, and expose no privileged bridge to the page. */
  authorizeScriptedInteractive?(binding: CourseTaskBinding): Promise<boolean>;
  /** Opt in per binding and capability. Includes reuse of media on this course. */
  authorizeMedia?(binding: CourseTaskBinding, kind: 'image' | 'tts'): Promise<boolean>;
}

/** First line of every validation feedback prompt; identifies those turns on resume. */
export const COURSE_TASK_VALIDATION_MARKER = 'The saved course was checked and is not ready yet.';

export class CourseTaskError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

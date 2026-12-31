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

export const COURSE_TASK_REFERENCES = Object.freeze([
  'stage-design/SKILL.md',
  'stage-dsl/SKILL.md',
  'stage-dsl/references/actions.md',
  'slide-dsl/SKILL.md',
  'slide-craft/SKILL.md',
  'slide-dsl/references/specialized-elements.md',
  'slide-dsl/references/export-and-parity.md',
  'stage-dsl/references/quiz.md',
  'stage-dsl/references/widget.md',
] as const);
export type CourseTaskReference = (typeof COURSE_TASK_REFERENCES)[number];

export interface CourseTaskHost {
  /** Omit for the shipped set. An empty selection disables reference reads. */
  selectReferences?(binding: CourseTaskBinding): Promise<readonly CourseTaskReference[]>;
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

export class CourseTaskError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

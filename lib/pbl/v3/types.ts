import type { AgentVoiceConfig } from '@openmaic/dsl';
import type { EvaluationResult, PblSessionState } from './domain/orchestration/types';
import type { AgentRole, StageDefinition } from './domain/project/project-schema';

export { isPBLV3Reference } from '@openmaic/dsl';
export type { PBLV3Reference } from '@openmaic/dsl';
export interface ArchiveFailure {
  environmentId: string;
  reason: import('@/lib/server/sandbox/checkpoint-errors').CheckpointFailureReason;
  stage: import('@/lib/server/sandbox/checkpoint-errors').CheckpointStage;
  retryable: boolean;
  firstIdleFailureAt: string | null;
  dirtyAt: string | null;
  /** A periodic attempt that ran beside an application; quiescing it may clear the cause. */
  besideApplication?: boolean;
}
export interface ArchiveDiscard {
  environmentId: string;
  at: string;
  checkpointRevision: number;
  checkpointAt: string | null;
  reason: ArchiveFailure['reason'];
}
export interface TeachingTurnReference {
  sessionId: string;
  inputSeq: number;
}

export interface LearningView {
  /** Exact saved PLAN presented for approval. Null while a saved-file read is inconclusive. */
  planApprovalHash?: string | null;
  /** Server-owned learner-wide V3 guide receipt, including prior V3 learning progress. */
  onboardingCompleted?: boolean;
  id: string;
  revision: number;
  title: string;
  application?: {
    title: string;
    description: string;
    standaloneFrontend?: true;
    choices?: { id: string; label: string; choice: string }[];
  };
  reportAvailable: boolean;
  completedFilesAvailable?: boolean;
  lifecycleError?: string | null;
  checkpointFailure?: ArchiveFailure | null;
  archiveDiscard?: ArchiveDiscard | null;
  environmentId: string | null;
  environment: {
    state: import('@/lib/sandbox/types').SandboxState;
    ready: boolean;
    releasing?: boolean;
  } | null;
  recovery: { checkpointRevision: number; progressReset: boolean } | null;
  state: PblSessionState;
  stage: StageDefinition;
  milestones?: {
    id: string;
    title: string;
    goal?: string;
    outcome?: string;
    concepts?: string[];
    deliverables?: string[];
    optional: boolean;
    stages: string[];
  }[];
  role: AgentRole | null;
  roleVoices?: Partial<Record<AgentRole, AgentVoiceConfig>>;
  /** The deployment lets the learner start this project over (a testing aid). */
  canReset?: boolean;
  /**
   * The current stage's explanation board. Present only when the deployment teaches with a
   * board; the workbench then shows the role as a companion beside it.
   */
  explainBoard?: {
    whiteboard: import('@openmaic/dsl').Whiteboard | null;
    lastSeq: number | null;
    /** Display history for the current stage's board, when supplied by the host. */
    delivery?: import('./board-presentation').BoardDelivery;
    /** Oldest first, excluding the current board's latest state; at most 24 pages. */
    pages?: {
      id: string;
      milestoneIndex: number;
      stageIndex: number;
      step: string;
      whiteboard: import('@openmaic/dsl').Whiteboard;
    }[];
  };
  actions: string[];
  files: string[];
  busy: boolean;
  /** Only the current learning and decision turn may run alongside a submitted decision. */
  canSubmitDecisionDuringReply?: boolean;
  /** The active coder turn was queued for the current saved test failure. */
  repairingTest?: boolean;
  /** Observation of the saved files against this milestone's last formal receipt. */
  testedVersion?: 'current' | 'changed' | 'unavailable';
  /** The installed suite checks a run made inside the application. */
  applicationEvidence?: { caseId: string; hint?: string };
  /** Last formal receipt for display when the current version cannot be verified. */
  lastTestResult?: Pick<
    EvaluationResult,
    'id' | 'status' | 'failureKind' | 'publicFeedback' | 'publicDiagnostics'
  >;
  /** First dispatch or retry of the existing host input, bound to its failed evaluation. */
  repairAction?: { type: 'repair' | 'retry'; evaluationId: string };
  conversation?: import('./conversation').LearningConversationEntry[];
  conversationHistory?: {
    sessionId: string;
    through: number;
    role: AgentRole;
    milestoneId?: string;
  }[];
  /** Current four-stage input whose optional chat suggestions still match the learner's progress. */
  suggestionTurn?: { kind: 'guided-start' | 'follow-up'; inputId: number };
  activitySequence?: number;
  task?: { title: string; goal: string };
  messages: { role: 'user' | 'assistant'; text: string }[];
  needsOpening?: boolean;
  /** The opening is still owed and teaching is idle, so its continuation can be requested now. */
  canResumeOpening?: boolean;
  canReconnectOpening?: boolean;
  /** Identifies the specific input or retry that a Stop control was shown for. */
  activeTeachingTurn?: TeachingTurnReference;
  roleRun: {
    status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'missing';
    failure: import('./conversation').LearningRunFailure | null;
    failureCode?: import('@/lib/agent/runtime/request-failure').ExecutionFailureCode | null;
    canRetry: boolean;
    /** A cancelled current input with a matching, host-accepted learner stop. */
    pausedByLearner?: true;
    pausedTurn?: TeachingTurnReference;
    /** Current stage input/attempt at this snapshot, including after generation finishes.
     * A follow-up from its paused display may supersede only this exact turn. */
    turn?: TeachingTurnReference;
  } | null;
  decisions: {
    id: string;
    prompt: string;
    responseType?: 'choice' | 'text';
    responseLabel?: string;
    requiresRationale?: boolean;
    rationaleLabel?: string;
    options: { id: string; label: string }[];
  }[];
  decisionSummary?: { id: string; prompt: string; choice: string; rationale?: string }[];
  questions: {
    q: string;
    options: string[];
    feedback?: {
      passed: boolean;
      selectedAnswer?: number;
      explanation?: string;
    };
  }[];
  evaluation: {
    id: string;
    state: string;
    stdout: string;
    stderr: string;
    purpose?: 'compile';
    isolatedSources?: true;
  } | null;
}

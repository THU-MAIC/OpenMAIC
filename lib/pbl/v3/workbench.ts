import type { EditBlockReason } from './edit-access';
import type { SandboxCommandResult, SandboxTerminal } from '@/lib/sandbox/types';
/** A passive snapshot, scoped to the enclosing workbench environment and epoch.
 * A supervised process still needs an HTTP observation and a ready browser document.
 */
export interface ApplicationRuntimeSnapshot {
  /** A committed source-affecting workspace event, not a learning revision or content hash. */
  sourceSequence: string;
  runId?: string;
  runState?: SandboxCommandResult['state'];
  blockedBy?: 'assessment' | 'command' | 'terminal';
  /** Detached assessments can keep an existing document live without admitting a new launch. */
  launchPaused: boolean;
}
export interface LearningWorkbench {
  environmentId: string;
  revision: number;
  epoch: number;
  canEdit: boolean;
  editReason?: EditBlockReason | null;
  canManageFiles: boolean;
  canRun: boolean;
  planning: boolean;
  /** Terminal application commands already observed in this environment. Absence does not prove liveness. */
  stoppedApplicationRunIds?: string[];
  applicationRuntime?: ApplicationRuntimeSnapshot;
  commands: SandboxCommandResult[];
  terminals: SandboxTerminal[];
}

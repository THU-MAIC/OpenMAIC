import { getClientTranslation } from '@/lib/i18n';
import type { SandboxErrorReason } from './errors';

const reasonKeys: Record<SandboxErrorReason, string> = {
  ENVIRONMENT_UNAVAILABLE: 'sandbox.errors.environmentUnavailable',
  ENVIRONMENT_BUSY: 'sandbox.errors.environmentBusy',
  STUDY_BUSY: 'sandbox.errors.environmentBusy',
  ENVIRONMENT_CHANGED: 'sandbox.errors.environmentChanged',
  PROGRESS_CHANGED: 'sandbox.errors.progressChanged',
  PBL_TEACHING_BUSY: 'pblV3.waitForReply',
  PBL_REPORT_PENDING: 'pblV3.reportCopy.waitFinal',
  WORKBENCH_ACCESS_DENIED: 'sandbox.errors.workbenchAccessDenied',
  WORKSPACE_FILE_CONFLICT: 'sandbox.errors.fileConflict',
  WORKSPACE_STOPPED: 'sandbox.errors.stopped',
  PBL_SOURCE_PATH: 'sandbox.errors.sourcePath',
  PBL_SOURCE_COUNT: 'sandbox.errors.sourceCount',
  PBL_SOURCE_SIZE: 'sandbox.errors.sourceSize',
  PBL_COMMAND_SIZE: 'sandbox.errors.commandSize',
  WORKSPACE_COMMAND_ACTIVE: 'sandbox.errors.commandActive',
  WORKSPACE_TERMINAL_ACTIVE: 'sandbox.errors.terminalActive',
  PBL_EXIT_ARTIFACT_UNCHANGED: 'pblV3.exit.artifactUnchanged',
  PBL_EXIT_PLAN_CHANGED: 'pblV3.exit.planChanged',
  PBL_EXIT_BUILD_REQUIRED: 'pblV3.exit.buildRequired',
  PBL_PLAN_EARLIER_CHANGED: 'pblV3.exit.planEarlierChanged',
  PBL_TEST_ALREADY_RECORDED: 'pblV3.testResult.sameVersion',
  PBL_REPAIR_STALE: 'pblV3.testResult.repairStale',
  PBL_EXIT_TESTS_STALE: 'pblV3.exit.testsStale',
};

/** The sentence of a workspace error. The server's own text only goes to the console. */
export function sandboxErrorMessage(error?: {
  code?: string;
  reason?: string;
  message?: string;
}): string {
  if (error?.code === 'PBL_WORKSPACE_MANAGED')
    return getClientTranslation('sandbox.errors.learningManaged');
  if (error?.code === 'PBL_PROMPT_SIZE')
    return getClientTranslation('sandbox.errors.teachingContextSize');
  if (error?.reason) {
    const key = Object.hasOwn(reasonKeys, error.reason)
      ? reasonKeys[error.reason as SandboxErrorReason]
      : 'sandbox.requestFailed';
    return getClientTranslation(key);
  }
  if (error?.code === 'SANDBOX_UNAVAILABLE')
    return getClientTranslation('sandbox.errors.unavailable');
  if (error?.code === 'SANDBOX_INVALID_REQUEST')
    return getClientTranslation('sandbox.errors.invalidRequest');
  if (error?.code === 'SANDBOX_UNSUPPORTED')
    return getClientTranslation('sandbox.errors.unsupported');
  if (error) console.warn('Sandbox request failed:', error);
  return getClientTranslation('sandbox.requestFailed');
}

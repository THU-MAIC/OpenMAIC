import type { ErrorCode, HostErrorCode } from '@/runtime/contract/schema/error-codes';

export type SandboxErrorReason =
  | 'ENVIRONMENT_UNAVAILABLE'
  | 'ENVIRONMENT_BUSY'
  | 'STUDY_BUSY'
  | 'ENVIRONMENT_CHANGED'
  | 'PBL_TEACHING_BUSY'
  | 'PBL_REPORT_PENDING'
  | 'PROGRESS_CHANGED'
  | 'WORKBENCH_ACCESS_DENIED'
  | 'WORKSPACE_FILE_CONFLICT'
  | 'WORKSPACE_STOPPED'
  | 'PBL_SOURCE_PATH'
  | 'PBL_SOURCE_COUNT'
  | 'PBL_SOURCE_SIZE'
  | 'PBL_COMMAND_SIZE'
  | 'WORKSPACE_COMMAND_ACTIVE'
  | 'WORKSPACE_TERMINAL_ACTIVE'
  | 'PBL_EXIT_ARTIFACT_UNCHANGED'
  | 'PBL_EXIT_PLAN_CHANGED'
  | 'PBL_EXIT_BUILD_REQUIRED'
  | 'PBL_PLAN_EARLIER_CHANGED'
  | 'PBL_TEST_ALREADY_RECORDED'
  | 'PBL_REPAIR_STALE'
  | 'PBL_EXIT_TESTS_STALE';

/** Only these fixed messages cross the HTTP boundary; SDK errors can contain credentials. */
export class SandboxError extends Error {
  constructor(
    readonly code: ErrorCode | HostErrorCode,
    readonly status: number,
    message: string,
    readonly reason?: SandboxErrorReason,
  ) {
    super(message);
    this.name = 'SandboxError';
  }
}

export function sandboxConflict(message: string, reason?: SandboxErrorReason): SandboxError {
  return new SandboxError('SANDBOX_CONFLICT', 409, message, reason);
}

export function sandboxNotFound(): SandboxError {
  return new SandboxError('SANDBOX_NOT_FOUND', 404, 'Sandbox environment not found.');
}

export function sandboxInvalid(message: string, reason?: SandboxErrorReason): SandboxError {
  return new SandboxError('SANDBOX_INVALID_REQUEST', 400, message, reason);
}

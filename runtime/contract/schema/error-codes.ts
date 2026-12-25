/**
 * Every error code of the Runtime's own: what a refused request answers
 * (`error.code`) and what a failed generation or a failed turn of the agent
 * reports (`errorCode`). A code
 * marked `copy` has a sentence of its own in the `errors` group of
 * `lib/i18n/locales` (`pnpm check:i18n-keys` compares the two); for a
 * `generic` one, the user can do nothing particular about it or the screen
 * that meets it has its own words, and the screen's general sentence is shown.
 *
 * Add a code, with its sentence, only where the user should do something
 * different about it. A host's and an adapter's codes are not listed (see
 * {@link hostErrorCode}).
 */
export const ERROR_CODES = {
  // Any request.
  UNAUTHENTICATED: 'copy',
  FORBIDDEN: 'generic',
  NOT_FOUND: 'generic',
  INVALID_REQUEST: 'generic',
  METHOD_NOT_ALLOWED: 'generic',
  NOT_IMPLEMENTED: 'generic',
  INTERNAL_ERROR: 'generic',
  RUNTIME_UNAVAILABLE: 'copy',
  TOO_MANY_STREAMS: 'generic',
  IDEMPOTENCY_KEY_REUSED: 'generic',
  OWNER_RETIRED: 'copy',
  OWNER_BUSY: 'copy',

  // Courses and folders.
  COURSE_GENERATING: 'generic',
  COURSE_NOT_FOUND: 'generic',
  COURSE_TOO_LARGE: 'generic',
  COURSE_VERSION_UNSUPPORTED: 'generic',
  FOLDER_NOT_FOUND: 'generic',
  FOLDER_NAME_EMPTY: 'generic',
  FOLDER_NAME_TOO_LONG: 'generic',
  FOLDER_NAME_DUPLICATE: 'generic',
  FOLDER_LIMIT_REACHED: 'generic',

  // Conversations.
  SESSION_NOT_ACTIVE: 'generic',
  QUESTION_CLOSED: 'generic',
  INVALID_ANSWER: 'generic',
  UNKNOWN_SKILL: 'generic',
  TURN_CHECK_FAILED: 'generic',
  CONTEXT_BUDGET_EXCEEDED: 'generic',

  // Project studies. The workbench uses the code and optional reason.
  PBL_BACKGROUND_ACCESS_REQUIRED: 'generic',
  PBL_BUSY: 'generic',
  PBL_NOT_FOUND: 'generic',
  PBL_PACKAGE_INVALID: 'generic',
  PBL_PROJECT_UNAVAILABLE: 'generic',
  PBL_RUNNER_DISABLED: 'generic',
  PBL_WORKSPACE_MANAGED: 'generic',
  INVALID_ENGINE_TRANSITION: 'generic',
  COURSE_ERROR_CODE_REQUIRED: 'generic',
  COURSE_LIFECYCLE_CONFLICT: 'generic',
  COURSE_NOT_ACTIVE: 'generic',
  COURSE_NOT_COMPLETED: 'generic',
  COURSE_RELEASE_IMMUTABLE_MISMATCH: 'generic',
  COURSE_RELEASE_MISMATCH: 'generic',

  // Project workspaces, previews and checkpoints.
  SANDBOX_ARCHIVE_INVALID: 'generic',
  SANDBOX_BODY_TOO_LARGE: 'generic',
  SANDBOX_BUSY: 'generic',
  SANDBOX_CHECKPOINT_CONFIG: 'generic',
  SANDBOX_CHECKPOINT_STORAGE_UNAVAILABLE: 'generic',
  SANDBOX_CONFIG_INVALID: 'generic',
  SANDBOX_CONFLICT: 'generic',
  SANDBOX_CSRF: 'generic',
  SANDBOX_DISABLED: 'generic',
  SANDBOX_FILE_ENCODING: 'generic',
  SANDBOX_FILE_NOT_FOUND: 'generic',
  SANDBOX_FILE_REFUSED: 'generic',
  SANDBOX_FILE_TOO_LARGE: 'generic',
  SANDBOX_GRANT_EXPIRED: 'generic',
  SANDBOX_INVALID_REQUEST: 'generic',
  SANDBOX_KEY_UNREADABLE: 'generic',
  SANDBOX_LIMIT: 'generic',
  SANDBOX_NOT_FOUND: 'generic',
  SANDBOX_PREVIEW_CAPACITY: 'generic',
  SANDBOX_PREVIEW_FORBIDDEN: 'generic',
  SANDBOX_PREVIEW_UNAVAILABLE: 'generic',
  SANDBOX_SESSION_FORBIDDEN: 'generic',
  SANDBOX_SETTINGS_FORBIDDEN: 'generic',
  SANDBOX_SETTINGS_LOCKED: 'generic',
  SANDBOX_STORAGE_LIMIT: 'generic',
  SANDBOX_STORAGE_UNAVAILABLE: 'generic',
  SANDBOX_UNAVAILABLE: 'generic',
  SANDBOX_UNSUPPORTED: 'generic',
  ASSET_STORAGE_PERMISSION: 'generic',
  CHECKPOINT_ARCHIVE_LIMIT: 'generic',
  CHECKPOINT_CHANGED: 'generic',
  CHECKPOINT_UNSUPPORTED_FILES: 'generic',
  CHECKPOINT_WORKSPACE_FULL: 'generic',
  CHECKPOINT_WORKSPACE_PERMISSION: 'generic',

  // Materials.
  MATERIAL_NOT_FOUND: 'generic',
  MATERIAL_QUOTA_EXCEEDED: 'generic',
  ASSET_QUOTA_EXCEEDED: 'generic',
  CONTENT_UNAVAILABLE: 'generic',
  INVALID_NAME: 'generic',
  UNSUPPORTED_TYPE: 'generic',
  INVALID_SIZE: 'generic',
  INVALID_PART: 'generic',
  UPLOAD_CHECK_FAILED: 'generic',
  UPLOAD_INCOMPLETE: 'generic',
  CONTENT_MISMATCH: 'generic',
  ALREADY_PROCESSING: 'generic',
  NOT_PROCESSING: 'generic',

  // Generations.
  ACTIVE_RUN_LIMIT: 'copy',
  RUN_STATE_CONFLICT: 'generic',
  GENERATION_FAILED: 'generic',
  QWEN_VC_RECLONE_REQUIRED: 'generic',
  CONTENT_SENSITIVE: 'generic',
  MEDIA_PLACEMENT_FAILED: 'generic',
  TASK_CONNECTION_CHANGED: 'generic',

  // The model services a generation or the agent calls, and their settings.
  MISSING_API_KEY: 'copy',
  MISSING_REQUIRED_FIELD: 'generic',
  MODEL_CONFIG_INVALID: 'copy',
  INVALID_URL: 'copy',
  PROVIDER_DISABLED: 'copy',
  PROVIDER_AUTH_FAILED: 'copy',
  PLAN_CONNECTION_EXPIRED: 'copy',
  PROVIDER_NOT_FOUND: 'copy',
  PROVIDER_UNREACHABLE: 'copy',
  PROVIDER_QUOTA_EXHAUSTED: 'copy',
  PROVIDER_ACTION_REQUIRED: 'generic',
  RATE_LIMITED: 'copy',
  UPSTREAM_ERROR: 'copy',
} as const satisfies Record<string, 'copy' | 'generic'>;

export type ErrorCode = keyof typeof ERROR_CODES;

/** A code a host or a provider's adapter chose: any string, passed on as it is. */
export type HostErrorCode = string & { readonly hostErrorCode: true };

export const hostErrorCode = (code: string) => code as HostErrorCode;

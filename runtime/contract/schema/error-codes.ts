/**
 * Every error code of the Runtime's own: what a refused request answers
 * (`error.code`) and what a failed generation reports (`errorCode`). A code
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

  // Materials.
  MATERIAL_NOT_FOUND: 'generic',
  MATERIAL_QUOTA_EXCEEDED: 'generic',
  ASSET_QUOTA_EXCEEDED: 'generic',
  CONTENT_UNAVAILABLE: 'generic',
  INVALID_NAME: 'generic',
  UNSUPPORTED_TYPE: 'generic',
  INVALID_SIZE: 'generic',
  INVALID_PART: 'generic',
  UPLOAD_INCOMPLETE: 'generic',
  CONTENT_MISMATCH: 'generic',
  ALREADY_PROCESSING: 'generic',
  NOT_PROCESSING: 'generic',

  // Generations.
  ACTIVE_RUN_LIMIT: 'copy',
  RUN_STATE_CONFLICT: 'generic',
  GENERATION_FAILED: 'generic',
  QWEN_VC_RECLONE_REQUIRED: 'generic',

  // The model services a generation calls, and their settings.
  MISSING_API_KEY: 'copy',
  MISSING_REQUIRED_FIELD: 'generic',
  MODEL_CONFIG_INVALID: 'copy',
  INVALID_URL: 'copy',
  PROVIDER_DISABLED: 'copy',
  PROVIDER_AUTH_FAILED: 'copy',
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

/** Only host-authored failures may surface their messages through project tools. */
export class CodingProjectError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'PROJECT_UNAVAILABLE'
      | 'PROJECT_SANDBOX_BUSY'
      | 'PROJECT_VERIFICATION_FAILED' = 'PROJECT_VERIFICATION_FAILED',
  ) {
    super(message);
  }
}

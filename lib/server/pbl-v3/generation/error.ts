import { PBLGenerationError } from '@openmaic/generation';

/** Only these host-authored failures are exposed on a paused project page. */
export class CodingProjectError extends PBLGenerationError {
  readonly httpStatus = 422;

  constructor(
    message: string,
    readonly code:
      | 'PROJECT_UNSUPPORTED'
      | 'PROJECT_UNAVAILABLE'
      | 'PROJECT_SANDBOX_BUSY'
      | 'PROJECT_VERIFICATION_FAILED' = 'PROJECT_VERIFICATION_FAILED',
  ) {
    super(message, { statusCode: 422 });
  }
}

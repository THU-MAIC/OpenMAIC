/** How the work on a job of `./worker.ts` ends when it does not succeed. */

/** The same job would fail the same way again: it fails now, with this `errorCode`. */
export class JobFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'JobFailure';
  }
}

/** Another worker has the job, or its owner cancelled it: this one stops. */
export class JobLeaseLostError extends Error {
  constructor() {
    super('The job is no longer this worker’s');
    this.name = 'JobLeaseLostError';
  }
}

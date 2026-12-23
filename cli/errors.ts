/** The exit codes of `openmaic`, documented in `cli/README.md`. */
export const EXIT = {
  ok: 0,
  /** Something this CLI did not expect, or a runtime that did not start. */
  unexpected: 1,
  usage: 2,
  /** No runtime reached, its credential refused, or its contract does not fit. */
  connection: 3,
  /** The runtime answered and refused the request. */
  refused: 4,
  /** What was followed stopped without getting done. */
  unfinished: 5,
  /** The conversation followed waits for an answer. */
  question: 6,
  interrupted: 130,
} as const;

/** A failure told to the user as its message alone. */
export class CliError extends Error {
  constructor(
    readonly exitCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

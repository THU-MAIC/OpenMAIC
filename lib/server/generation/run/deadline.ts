/** Default budgets in milliseconds. A timeout is a retryable failure. */
export const STEP_DEADLINES_MS = {
  /**
   * One material's extraction, once a worker runs it (1.1.x declared no
   * budget; the platform's default applied).
   */
  materialAnalysis: 300_000,
  /** Research (1.1.x declared no budget; the platform's default applied). */
  research: 300_000,
  /** The outline, its own stream retries included. */
  outline: 300_000,
  agentProfiles: 120_000,
  /** Per attempt, including retries on a fresh budget. */
  sceneContent: 300_000,
  /** Allow headroom for thinking models taking up to two minutes per attempt. */
  sceneActions: 180_000,
  /** Per clip attempt (POST /api/generate/tts). */
  narrationClip: 30_000,
} as const;

// Node schedules larger setTimeout delays after just 1 ms.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function deadlineFromEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const ms = Number(raw);
  if (!/^\d+$/.test(raw) || ms < 1 || ms > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `${name} must be a positive integer up to ${MAX_TIMER_DELAY_MS} ms, got ${JSON.stringify(raw)}`,
    );
  }
  return ms;
}

/** Read at boot for validation and once per claimed run for all its attempts. */
export function generationStepDeadlines() {
  const llm = deadlineFromEnv('OPENMAIC_GENERATION_LLM_STEP_DEADLINE_MS');
  const content = deadlineFromEnv('OPENMAIC_GENERATION_SCENE_CONTENT_DEADLINE_MS');
  return {
    ...STEP_DEADLINES_MS,
    research: llm ?? STEP_DEADLINES_MS.research,
    outline: llm ?? STEP_DEADLINES_MS.outline,
    agentProfiles: llm ?? STEP_DEADLINES_MS.agentProfiles,
    sceneContent: content ?? llm ?? STEP_DEADLINES_MS.sceneContent,
    sceneActions: llm ?? STEP_DEADLINES_MS.sceneActions,
  };
}

/** A step ran out of its budget. A gateway timeout to the retries: retried. */
export class StepTimeoutError extends Error {
  readonly statusCode = 504;

  constructor(label: string, ms: number) {
    super(`${label} did not finish within ${ms / 1000} s`);
    this.name = 'StepTimeoutError';
  }
}

/**
 * Run `call` with a signal that aborts when the run's signal does (a lost
 * lease, a deleted course, shutdown) or when `ms` pass. A timeout rejects
 * with {@link StepTimeoutError} even if the call ignores its signal; the
 * run's own abort rejects as an abort.
 */
export async function withDeadline<T>(
  label: string,
  ms: number,
  runSignal: AbortSignal,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), ms);
  const signal = AbortSignal.any([runSignal, timeout.signal]);
  const failure = () =>
    runSignal.aborted
      ? (runSignal.reason ?? new DOMException('Aborted', 'AbortError'))
      : new StepTimeoutError(label, ms);
  try {
    return await new Promise<T>((resolve, reject) => {
      if (signal.aborted) {
        reject(failure());
        return;
      }
      signal.addEventListener('abort', () => reject(failure()), { once: true });
      call(signal).then(resolve, (error) => reject(signal.aborted ? failure() : error));
    });
  } finally {
    clearTimeout(timer);
  }
}

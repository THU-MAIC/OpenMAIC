/** Server-only agent runtime configuration. */
const numberFromEnv = (value: string | undefined, fallback: number) =>
  value ? Number(value) : fallback;
/** Whole milliseconds; any other value (e.g. "25s", "0x10" or a blank) keeps the default. */
const durationFromEnv = (value: string | undefined, fallback: number) =>
  value && /^\s*\d+\s*$/.test(value) ? Number(value) : fallback;

function positiveIntegerFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

export const agentRuntimeConfig = {
  /** How often the runner scans for claimable sessions. */
  scanIntervalMs: numberFromEnv(process.env.OPENMAIC_AGENT_RUNTIME_SCAN_INTERVAL_MS, 1000),
  /** How often a running session's lease heartbeat is refreshed. */
  heartbeatIntervalMs: numberFromEnv(process.env.OPENMAIC_AGENT_RUNTIME_HEARTBEAT_MS, 2000),
  /**
   * A running session with an older heartbeat is orphaned and may be resumed
   * elsewhere. Keep this comfortably above the heartbeat interval so a slow
   * heartbeat is not mistaken for a dead worker.
   */
  leaseTtlMs: numberFromEnv(process.env.OPENMAIC_AGENT_RUNTIME_LEASE_TTL_MS, 10_000),
  /** Maximum sessions one application instance runs concurrently. */
  maxConcurrent: numberFromEnv(process.env.OPENMAIC_AGENT_RUNTIME_MAX_CONCURRENT, 2),
  /** Maximum consecutive unattended starts or resumptions. */
  maxAttempts: numberFromEnv(process.env.OPENMAIC_AGENT_RUNTIME_MAX_ATTEMPTS, 5),
  /**
   * Total budget stop() waits for running sessions on shutdown: first a drain
   * window in which in-flight turns finish and settle normally, then a
   * force-abort with the last 5 s (STOP_SETTLE_MARGIN_MS) reserved for the
   * handoff writes (interrupted receipts, lease release). The platform's
   * SIGTERM grace should be longer: k8s terminationGracePeriodSeconds defaults
   * to 30 s, while docker stop_grace_period defaults to 10 s, which this
   * default fills. `next dev` kills the server 100 ms after Ctrl+C, so there
   * the default is the handoff margin alone: sessions are handed off at once.
   */
  stopTimeoutMs: durationFromEnv(
    process.env.OPENMAIC_AGENT_RUNTIME_STOP_TIMEOUT_MS,
    process.env.NODE_ENV === 'development' ? 5_000 : 10_000,
  ),
  /**
   * Native conversation compaction is on by default; set
   * OPENMAIC_AGENT_COMPACTION_ENABLED=false to turn it off. The context budget
   * check runs either way: with compaction off, a request over the model's
   * budget is blocked instead of being summarized. Reserve/keep are present
   * only when explicitly set; otherwise the runtime scales them to the driver
   * model's context window.
   */
  compaction: {
    enabled: process.env.OPENMAIC_AGENT_COMPACTION_ENABLED !== 'false',
    ...(process.env.OPENMAIC_AGENT_COMPACTION_RESERVE_TOKENS
      ? {
          reserveTokens: numberFromEnv(process.env.OPENMAIC_AGENT_COMPACTION_RESERVE_TOKENS, 0),
        }
      : {}),
    ...(process.env.OPENMAIC_AGENT_COMPACTION_KEEP_RECENT_TOKENS
      ? {
          keepRecentTokens: numberFromEnv(
            process.env.OPENMAIC_AGENT_COMPACTION_KEEP_RECENT_TOKENS,
            0,
          ),
        }
      : {}),
  },
  /** Directory skills are loaded from. Overridable so a deployment can mount its own set. */
  skillsDir: process.env.OPENMAIC_AGENT_SKILLS_DIR ?? `${process.cwd()}/skills/agent-runtime`,
  /** Classroom catalog is independent of the authoring skill directory. */
  classroomSkillsDir:
    process.env.OPENMAIC_CLASSROOM_SKILLS_DIR ?? `${process.cwd()}/skills/classroom`,
  /** Audio/video upload safety ceiling; defaults to the same 50 MiB cap as documents/images. */
  maxUploadBytes: positiveIntegerFromEnv('OPENMAIC_AGENT_MAX_UPLOAD_BYTES', 50 * 1024 * 1024),
  /** Document/image cap, aligned with the course material cap of generation runs. */
  maxDocumentBytes: positiveIntegerFromEnv('MATERIALS_MAX_DOCUMENT_BYTES', 50 * 1024 * 1024),
  /** Maximum number of active material records retained by one owner. */
  maxMaterialsPerOwner: numberFromEnv(process.env.MATERIALS_MAX_COUNT_PER_OWNER, 100),
  /** Maximum aggregate bytes across one owner's active material records. */
  maxMaterialBytesPerOwner: numberFromEnv(
    process.env.MATERIALS_MAX_TOTAL_BYTES_PER_OWNER,
    2 * 1024 * 1024 * 1024,
  ),
} as const;

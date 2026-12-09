/** Observations are not formal test results or learner approvals. */
export interface ApplicationObservation {
  observedAt: string;
  state: 'stopped' | 'starting' | 'running' | 'failed' | 'unknown';
  commandState?: string;
  exitCode?: number | null;
  httpStatus?: number;
  sourceChanged?: boolean;
  /** The supervised command observed by the server. Only comparable within its environment and epoch. */
  runId?: string;
  /** An open found this command cancelled. It has no live document to attach. */
  cancelledRunId?: string;
  output?: string;
  preview?: { url: string; expiresAt: number };
}

export const APPLICATION_CAPABILITY = 'pbl-v3-application@1';
export const STANDALONE_FRONTEND_CAPABILITY = 'pbl-v3-standalone-frontend@1';
export const JAVA_APPLICATION_CAPABILITY = 'pbl-v3-java-application@1';

/** Optional source fence for clients sharing the existing application request body. */
export const APPLICATION_SOURCE_HEADER = 'x-openmaic-application-source-sequence';

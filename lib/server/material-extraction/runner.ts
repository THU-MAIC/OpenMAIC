import { isDatabaseConnectionError } from '@/lib/persistence/database-connection';
import { classifyHostFailure } from '@/lib/server/generation-run-hooks/runtime';
import { ModelAuthorizationError } from '@/lib/server/model-config/model-authorization';
import { randomUUID } from 'node:crypto';

import type { PgAgentSessionMaterialStore } from '@openmaic/storage/material/pg';

import { agentRuntimeConfig } from '@/lib/server/agent-runtime/config';
import { getAgentSessionMaterialStore } from '@/lib/server/agent-runtime/session-materials';

import { extractClaimedSessionMaterial } from './extract';
import {
  ExtractionRefusedError,
  isTransientExtractionError,
  MaterialExtractionError,
} from './errors';

export interface MaterialExtractionRunnerHandle {
  workerId: string;
  stop(options?: { timeoutMs?: number }): Promise<void>;
}

export interface MaterialExtractionRunnerDependencies {
  getStore?: () => Promise<PgAgentSessionMaterialStore>;
  execute?: typeof extractClaimedSessionMaterial;
}

/** Whether to extract again by itself; a host that refused is asked only when someone tries again. */
function isRetryable(error: unknown): boolean {
  if (error instanceof ModelAuthorizationError || error instanceof ExtractionRefusedError) {
    return false;
  }
  return classifyHostFailure(error)?.retryable ?? isTransientExtractionError(error);
}

/** Claim and settle one job. Exported so the failure path is contract-testable. */
export async function runNextMaterialExtraction(
  store: PgAgentSessionMaterialStore,
  workerId: string,
  execute: typeof extractClaimedSessionMaterial = extractClaimedSessionMaterial,
): Promise<boolean> {
  const claim = await store.claimNextExtraction(workerId, {
    leaseTtlMs: agentRuntimeConfig.leaseTtlMs,
  });
  if (!claim) return false;
  const heartbeat = setInterval(() => {
    // A heartbeat that did not land renews nothing; the lease decides.
    store.heartbeatExtraction(claim.material.id, workerId).catch((error) => {
      if (isDatabaseConnectionError(error)) return;
      console.warn('[material-extraction] heartbeat failed', error);
    });
  }, agentRuntimeConfig.heartbeatIntervalMs);
  try {
    await execute(claim);
  } catch (error) {
    // Nothing to settle: the lease expires, and the job is claimed again.
    if (isDatabaseConnectionError(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    // The diagnostic is for operators: tools give the model only a stable reason.
    console.warn(`[material-extraction] ${claim.material.id} failed: ${reason}`);
    await store.settleExtractionFailure(
      claim.material.id,
      workerId,
      reason,
      isRetryable(error),
      // The classification extraction already made, stored with the settlement
      // (#1880); an unclassified failure stores none.
      error instanceof MaterialExtractionError ? error.reasonCode : undefined,
    );
  } finally {
    clearInterval(heartbeat);
  }
  return true;
}

/** Start the process-scoped, lease-fenced extraction queue scanner. */
export function startMaterialExtractionRunner(
  dependencies: MaterialExtractionRunnerDependencies = {},
): MaterialExtractionRunnerHandle {
  const workerId = `${process.pid}:${randomUUID()}`;
  const getStore = dependencies.getStore ?? getAgentSessionMaterialStore;
  const execute = dependencies.execute ?? extractClaimedSessionMaterial;
  const running = new Set<Promise<void>>();
  let stopping = false;

  const scan = async () => {
    if (stopping) return;
    try {
      const store = await getStore();
      const available = agentRuntimeConfig.maxConcurrent - running.size;
      for (let index = 0; !stopping && index < available; index += 1) {
        const job: Promise<void> = runNextMaterialExtraction(store, workerId, execute)
          .then(() => undefined)
          .catch((error) => {
            if (isDatabaseConnectionError(error)) return;
            console.error('[material-extraction] job failed before settlement', error);
          })
          .finally(() => running.delete(job));
        running.add(job);
      }
    } catch (error) {
      if (!isDatabaseConnectionError(error)) {
        console.error('[material-extraction] scan failed', error);
      }
    }
  };
  const timer = setInterval(() => void scan(), agentRuntimeConfig.scanIntervalMs);
  void scan();

  return {
    workerId,
    async stop(options) {
      stopping = true;
      clearInterval(timer);
      const deadline = Date.now() + (options?.timeoutMs ?? 15_000);
      while (running.size > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
  };
}
